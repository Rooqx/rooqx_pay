import { originalRoute, sameRoute, type PaymentRoute } from "../payments/route";
import { readAdjustmentBaseline } from "../payments/adjustment-baseline";
import { createHash } from "node:crypto";
import { types } from "node:util";
import { sql, type Selectable } from "kysely";
import { RooqxError, isRooqxError } from "../../foundation/errors";
import { assertPositivePrincipalMinor, createCanonicalMoney, isSupportedCurrency } from "../../foundation/money";
import { generateReference } from "../../foundation/reference";
import { decodePgInt8, encodePgInt8 } from "../../infra/database/codecs";
import type { DatabaseSchema, RefundsTable, PaymentsTable, AdjustmentCasesTable } from "../../infra/database/schema";
import { runTransaction, type DatabaseTransaction } from "../../infra/database/transaction";
import type { DatabaseClient } from "../../infra/database/client";
import { assertUuidV7, generateUuidV7 } from "../../infra/database/uuid";
import { lockCustomer, scopeColumns } from "../checkout/orders";
import { refundCapacity, transitionRefund, type RefundOutcome } from "./policy";
import { assessConfirmedRefund } from "../credits/purchase";
import { observationIdentity, reservationFactKey } from "./facts";
import { allocateItems, normalizeItems, type ReturnItem } from "./items";
import { historicalPaymentBinding } from "../customers";
import type { MerchantBinding } from "../../infra/vault/eligibility";
import { correlateObservation, type PaymentMethod, type ProviderAdapter, type RequestFor } from "../../infra/providers/contract";
import { stripeRequestDigest } from "../../infra/providers/stripe";
import { paystackRequestDigest } from "../../infra/providers/paystack";
import { encodeProviderAmount } from "../../infra/providers/money";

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
  readonly reason?:string;
  readonly items?:readonly ReturnItem[];
  readonly shippingMinor?:bigint;
  readonly shippingTaxMinor?:bigint;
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
  if(Object.keys(r).some(k=>!["projectId","environment","customerId","paymentId","businessKey","currency","amountMinor","reverseUnits","actorRef","destination","reason","items","shippingMinor","shippingTaxMinor"].includes(k))) invalid();
  if(typeof r.currency!=="string" || !/^[A-Z]{3}$/.test(r.currency)) invalid();
  if(r.amountMinor!==undefined) assertPositivePrincipalMinor(r.amountMinor as bigint);
  if(r.reverseUnits!==undefined && typeof r.reverseUnits!=="boolean") invalid();
  const items=r.items===undefined?undefined:normalizeItems(r.items);
  for(const v of [r.shippingMinor,r.shippingTaxMinor]) if(v!==undefined && (typeof v!=="bigint" || v<0n)) invalid();
  if(items===undefined && (r.shippingMinor!==undefined || r.shippingTaxMinor!==undefined)) invalid();
  return {...scope,businessKey:opaque(r.businessKey),currency:r.currency,actorRef:opaque(r.actorRef),destination:opaque(r.destination),
    ...(r.reason===undefined?{}:{reason:opaque(r.reason)}),
    ...(items===undefined?{}:{items,shippingMinor:(r.shippingMinor??0n) as bigint,shippingTaxMinor:(r.shippingTaxMinor??0n) as bigint}),
    ...(r.amountMinor===undefined?{}:{amountMinor:r.amountMinor as bigint}),
    ...(r.reverseUnits===undefined?{}:{reverseUnits:r.reverseUnits as boolean})};
}
function refundQuery(tx:RefundTx,s:RefundScope) {
  return tx.db.selectFrom("refunds").selectAll().where("project_id","=",s.projectId)
    .where("environment","=",s.environment).where("customer_id","=",s.customerId).where("payment_id","=",s.paymentId);
}
async function lockedPayment(tx:RefundTx,s:RefundScope,requireCapture=true) {
  await lockCustomer(tx,s);
  const p=await tx.db.selectFrom("payments").selectAll().where("project_id","=",s.projectId)
    .where("environment","=",s.environment).where("customer_id","=",s.customerId).where("id","=",s.paymentId)
    .forUpdate().executeTakeFirst();
  if(!p || requireCapture && (p.status!=="succeeded" || p.capture_id===null || p.captured_at===null)) invalid();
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
  const baseline=await readAdjustmentBaseline(tx,s);
  if(baseline.principal>0n || baseline.uncertain || baseline.correctionPending) return true;
  const cases=await tx.db.selectFrom("adjustment_cases").select(["kind","case_ref","resolution"]).where("project_id","=",s.projectId)
    .where("environment","=",s.environment).where("customer_id","=",s.customerId).where("payment_id","=",s.paymentId).execute();
  if(cases.some(c=>c.resolution===null)) return true;
  if(!cases.some(c=>c.kind==="refund_credit_pending")) return false;
  // Even a closed review cannot discard an unassessed, explicitly deferred credit obligation.
  return hasDeferredCredits(await refundQuery(tx,s).execute(),await assessedRefundIds(tx,s),cases);
}
/** Make the capture's grant revocation effective without rewriting earlier revocations. */
async function revokeCaptureGrants(tx:RefundTx,s:RefundScope,now:Date) {
  await tx.db.updateTable("entitlement_grants").set({revoked_at:now}).where("project_id","=",s.projectId)
    .where("environment","=",s.environment).where("customer_id","=",s.customerId).where("payment_id","=",s.paymentId)
    .where(eb=>eb.or([eb("revoked_at","is",null),eb("revoked_at",">",now)])).execute();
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
  const legacy=[1,r.paymentId,r.currency,r.amountMinor?.toString()??null,r.reverseUnits??null,r.destination];
  // Preserve the original digest for older reservations; new intent cannot alias a legacy request.
  const hashVersion=r.reason===undefined && r.items===undefined?1:2;
  const requestHash=createHash("sha256").update(JSON.stringify(hashVersion===1?legacy:
    [2,...legacy.slice(1),r.reason??null,r.items??null,r.shippingMinor?.toString()??null,r.shippingTaxMinor?.toString()??null])).digest("hex");
  // A single local transaction completes this private command namespace; it has no remote lease.
  const namespace={project_id:r.projectId,environment:r.environment,owner_scope:r.customerId,
    operation_kind:OPERATION,business_key:r.businessKey};
  await tx.db.insertInto("idempotency_keys").values({id:generateUuidV7(),...namespace,hash_version:hashVersion,
    request_hash:requestHash,state:"claimed",resource_id:null,outcome:null,cache_until:null,safe_response:null,
    lease_owner:null,lease_until:null,next_reconcile_at:null,last_admitted_at:null,last_error_code:null})
    .onConflict(c=>c.columns(["project_id","environment","owner_scope","operation_kind","business_key"]).doNothing()).execute();
  const command=await tx.db.selectFrom("idempotency_keys").selectAll().where("project_id","=",r.projectId)
    .where("environment","=",r.environment).where("owner_scope","=",r.customerId).where("operation_kind","=",OPERATION)
    .where("business_key","=",r.businessKey).forUpdate().executeTakeFirstOrThrow();
  if(command.hash_version!==1 && command.hash_version!==2) throw new RooqxError("OUTCOME_UNKNOWN");
  if(command.hash_version!==hashVersion || command.request_hash!==requestHash) throw new RooqxError("IDEMPOTENCY_CONFLICT");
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
  const hasLines=revision.mode==="payment" && typeof revision.terms==="object" && revision.terms!==null &&
    !Array.isArray(revision.terms) && Array.isArray(revision.terms.lineItems);
  if(r.items!==undefined && !hasLines) invalid();
  const full=r.items===undefined && (r.amountMinor===undefined || r.amountMinor===capacity.remaining);
  // A previous unallocated cash adjustment prevents automated item allocation, not cash-only refunds.
  const allocated=r.items!==undefined || (full && hasLines && previous.every(p=>p.status==="failed" || p.allocation!==null))
    ?allocateItems(revision.terms,decodePgInt8(payment.amount_minor),previous,r.items,r.shippingMinor??0n,r.shippingTaxMinor??0n):undefined;
  const amount=allocated?.amount??r.amountMinor??capacity.remaining;
  if(allocated && ((r.amountMinor!==undefined && amount!==r.amountMinor) || (full && amount!==capacity.remaining))) invalid();
  assertPositivePrincipalMinor(amount);
  if(amount>capacity.remaining) invalid();
  const now=await tx.readClockTimestamp();
  const refund=await tx.db.insertInto("refunds").values({id:generateUuidV7(),...scopeColumns(r),payment_id:r.paymentId,
    account_id:payment.account_id,amount_minor:encodePgInt8(amount),currency:payment.currency,business_key:r.businessKey,
    provider_ref:generateReference("refund"),remote_id:null,reverse_units:reverseUnits,allocation:allocated?JSON.stringify(allocated.allocation):null,sent_at:null,
    status:"pending",lease_owner:null,lease_until:null,next_reconcile_at:now,last_admitted_at:null,last_error_code:null})
    .returningAll().executeTakeFirstOrThrow();
  await tx.db.insertInto("payment_events").values({id:generateUuidV7(),...scopeColumns(r),account_id:payment.account_id,
    payment_id:payment.id,refund_id:refund.id,case_id:null,fact_key:reservationFactKey(refund.id),kind:"refund_reserved",
    source:"refunds",correlation_id:command.id,observed_at:now,
    facts:JSON.stringify({destination:r.destination,reason:r.reason??null,purchasePolicy,reverseUnits,amountMinor:refund.amount_minor,currency:refund.currency})}).execute();
  await tx.db.updateTable("idempotency_keys").set({state:"completed",resource_id:refund.id,outcome:"applied"})
    .where("id","=",command.id).execute();
  await projectRefunds(tx,r,decodePgInt8(payment.amount_minor),[...previous,refund]);
  await audit(tx,r,refund.id,"refund.reserve",r.actorRef,command.id);
  return refund;
}
/** Host authorization is evaluated anew for each exact scoped operation, even replay.
 * The host must authenticate the actor and approve the requested business intent before returning true.
 */
export type AuthorizeRefund = (operation:"create"|"get"|"list", scope:Readonly<RefundScope>,
  detail:Readonly<RefundRequest>|string|undefined)=>Promise<boolean>;

/** Internal merchant service. Creation commits the durable reservation; it never authorizes a provider
 * send itself. The dispatcher must claim it after commit (and reuse existing rail authorization).
 */
export function createRefundService(db:DatabaseClient<DatabaseSchema>,authorize:AuthorizeRefund) {
  async function committed<T>(work:(tx:RefundTx)=>Promise<T>):Promise<T> {
    const result=await runTransaction(db,work);
    if(result.status!=="committed") throw result.error;
    return result.value;
  }
  return {
    /** Authorize approved intent, then create or replay its permanent local reservation. */
    async create(input:RefundRequest):Promise<Refund> {
      const request=requestSnapshot(input);
      if(request.reason===undefined) invalid();
      const scope=scopeSnapshot(request);
      if(await authorize("create",Object.freeze(scope),structuredClone(request))!==true) invalid();
      return committed(tx=>reserveRefund(tx,request));
    },
    /** Retrieve only a refund owned by the exact authenticated project, environment, customer and payment. */
    async get(input:RefundScope,refundId:string):Promise<Refund> {
      const scope=scopeSnapshot(input);assertUuidV7(refundId);
      if(await authorize("get",Object.freeze(scope),refundId)!==true) invalid();
      return committed(async tx=>{
        await lockedPayment(tx,scope);
        const row=await refundQuery(tx,scope).where("id","=",refundId).executeTakeFirst();
        if(!row) invalid();
        return row;
      });
    },
    /** List the authorized original payment's refunds in stable order. */
    async list(input:RefundScope):Promise<Refund[]> {
      const scope=scopeSnapshot(input);
      if(await authorize("list",Object.freeze(scope),undefined)!==true) invalid();
      return committed(async tx=>{
        await lockedPayment(tx,scope);
        return refundQuery(tx,scope).orderBy("id").execute();
      });
    }
  };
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
  const merchant=await tx.db.selectFrom("merchant_provider_accounts").select(["verified_at","disabled_at","provider","merchant_ref"])
    .where("project_id","=",s.projectId).where("environment","=",s.environment)
    .where("id","=",payment.account_id).executeTakeFirst();
  const merchantReady=merchant!==undefined && merchant.verified_at!==null && merchant.disabled_at===null;
  // Notification and repair reads can never spend first-send authority.
  const qualified=admission==="dispatch" && merchantReady &&
    await originalRoute(tx,payment,{provider:merchant.provider,merchantRef:merchant.merchant_ref});
  const dispatch=!!qualified && safeRefundHistory(payment,refunds) && refund.status==="pending" && refund.sent_at===null && payment.dispute_status==="none" && !await blockedPayment(tx,s);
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
function evidenceFields(e:Record<string,unknown>):Omit<RefundEvidence,"outcome"> {
  assertUuidV7(e.owner);assertUuidV7(e.accountId);
  if(typeof e.generation!=="string" || encodePgInt8(decodePgInt8(e.generation))!==e.generation) invalid();
  assertPositivePrincipalMinor(e.amountMinor as bigint);
  for(const v of [e.captureId,e.reference,...(e.remoteId===undefined?[]:[e.remoteId])])
    if(typeof v!=="string" || v.length===0 || v.length>512 || /[\x00-\x1f\x7f]/u.test(v)) invalid();
  if(typeof e.currency!=="string" || !/^[A-Z]{3}$/.test(e.currency)) invalid();
  return {owner:e.owner as string,generation:e.generation,factKey:opaque(e.factKey),
    accountId:e.accountId as string,captureId:e.captureId as string,reference:e.reference as string,
    amountMinor:e.amountMinor as bigint,currency:e.currency,actorRef:opaque(e.actorRef),
    ...(e.remoteId===undefined?{}:{remoteId:e.remoteId as string})};
}
function evidenceSnapshot(input:RefundEvidence):RefundEvidence {
  const e=data(input);
  const outcome=e.outcome;
  if(outcome!=="processing" && outcome!=="uncertain" && outcome!=="needs_attention" && outcome!=="succeeded" && outcome!=="failed") invalid();
  return {...evidenceFields(e),outcome};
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
async function appendObservation(tx:RefundTx,s:RefundScope,refund:Refund,e:RefundEvidence|RefundReversalEvidence,now:Date,eventId:string,
  identity:{key:string;digest:string},active:boolean,credit:CreditDisposition,incident?:ReviewCase,correction=false) {
  // The parent lock serializes lookup and insert. Never suppress an insert and audit an orphan ID.
  await tx.db.insertInto("payment_events").values({id:eventId,...scopeColumns(s),account_id:refund.account_id,payment_id:s.paymentId,
    refund_id:refund.id,case_id:incident?.id??null,fact_key:identity.key,kind:active?(correction?"refund_reversal_correction":"refund_observed"):"refund_stale_evidence",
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
  const baseline=await readAdjustmentBaseline(tx,s);
  const committedPrincipal=current.filter(r=>!["failed","reversed"].includes(r.status))
    .reduce((n,r)=>n+decodePgInt8(r.amount_minor),baseline.principal);
  needsReview ||= !safeRefundHistory(payment,current) || committedPrincipal>decodePgInt8(payment.amount_minor) ||
    baseline.uncertain || baseline.correctionPending;
  let incident=needsReview?await ensureReview(tx,s,refund,now,eventId,cases):undefined;
  // An unrelated reservation's case cannot erase a safe confirmed refund's credit obligation.
  // Reverification also repairs a missing assessment on an already-succeeded cash projection.
  const credit=await creditDisposition(tx,s,payment,updated,current,cases,now,eventId,
    !mismatch && e.outcome==="succeeded" && !needsReview);
  if(credit.status==="pending_review") { needsReview=true;incident=credit.case; }
  await appendObservation(tx,s,refund,e,now,eventId,identity,true,credit,incident);
  await projectRefunds(tx,s,decodePgInt8(payment.amount_minor),current);
  if(!needsReview && !mismatch && e.outcome==="succeeded" &&
    current.filter(r=>r.status==="succeeded").reduce((n,r)=>n+decodePgInt8(r.amount_minor),0n)===decodePgInt8(payment.amount_minor)) {
    // Scheduled revocations are still live. A full verified return ends only this capture's grants now.
    await revokeCaptureGrants(tx,s,now);
  }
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

/** An authoritative, individual refund reversal, not a rejected read or charge dispute.
 * The trusted verifier must establish that money from a previously confirmed refund was reversed.
 * An already bound individual remote refund ID is mandatory; generic charge evidence is insufficient.
 */
export type RefundReversalEvidence = Omit<RefundEvidence,"outcome"|"remoteId"> & {
  readonly outcome:"reversed"; readonly remoteId:string;
};

/** Records a confirmed refund correction without reinstating grants or credit units.
 * Reviewed accounting remains mandatory before automation can resume (RFC-001 F07).
 * The provider verifier is responsible for authenticating the reversal outside this transaction.
 */
export async function recordRefundReversal(tx:RefundTx,input:RefundScope,refundId:string,supplied:RefundReversalEvidence):
  Promise<"applied"|"replayed"|"stale"|"review"> {
  const s=scopeSnapshot(input),raw=data(supplied);
  if(raw.outcome!=="reversed" || raw.remoteId===undefined) invalid();
  const verified=evidenceFields(raw);
  if(!verified.remoteId) invalid();
  const e:RefundReversalEvidence={...verified,outcome:"reversed",remoteId:verified.remoteId};
  assertUuidV7(refundId);
  const payment=await lockedPayment(tx,s),history=await lockedRefunds(tx,s);
  const refund=history.find(r=>r.id===refundId);
  if(!refund) invalid();
  const cases=await lockedReviewCases(tx,s),now=await tx.readClockTimestamp();
  const active=refund.generation===e.generation && refund.lease_owner===e.owner && refund.lease_until!==null && refund.lease_until>now;
  const identity=await observationIdentity(tx,s,refund.id,refund.account_id,e,active);
  if(identity.duplicate) return active?"replayed":"stale";
  const eventId=generateUuidV7();
  const noCredit:CreditDisposition={status:"not_required",newAssessment:false};
  if(!active) {
    await appendObservation(tx,s,refund,e,now,eventId,identity,false,noCredit);
    return "stale";
  }
  const mismatch=identity.conflict || refund.account_id!==e.accountId || payment.account_id!==e.accountId ||
    payment.capture_id!==e.captureId || refund.provider_ref!==e.reference || refund.currency!==e.currency ||
    payment.currency!==e.currency || decodePgInt8(refund.amount_minor)!==e.amountMinor || refund.remote_id!==e.remoteId ||
    !["succeeded","reversed"].includes(refund.status);
  const correction=!mismatch && refund.status==="succeeded";
  // Even an exact reversal is a correction, never a fresh credit or access grant.
  const incident=await ensureReview(tx,s,refund,now,eventId,cases);
  if(correction) {
    // A full projection already denies access, even if a reviewed success or an older writer
    // left its grant live. Persist that denial before removing the projection; only review
    // may restore access. A partial-only refund never denied access and needs no grant change.
    if(payment.refund_status==="full") await revokeCaptureGrants(tx,s,now);
    await tx.db.updateTable("refunds").set({status:"reversed",next_reconcile_at:null})
      .where("id","=",refund.id).execute();
    await projectRefunds(tx,s,decodePgInt8(payment.amount_minor),history.map(r=>r.id===refund.id?{...r,status:"reversed"}:r));
  }
  const revision=await tx.db.selectFrom("order_revisions").select("mode").where("id","=",payment.revision_id)
    .where("project_id","=",s.projectId).where("environment","=",s.environment).where("customer_id","=",s.customerId).executeTakeFirstOrThrow();
  const credit=correction && revision.mode==="credits"?
    {status:"pending_review" as const,newAssessment:false as const,case:await ensureReview(tx,s,refund,now,eventId,cases,"refund_credit_pending")}:noCredit;
  await appendObservation(tx,s,refund,e,now,eventId,identity,true,credit,incident,correction);
  await audit(tx,s,refund.id,correction?"refund.reverse":"refund.reversal.review",e.actorRef,eventId);
  await enqueueRefundHook(tx,s,refund,eventId,now,true,incident);
  const fenced=await tx.db.selectFrom("refunds").select("id").where("id","=",refund.id)
    .where("generation","=",e.generation).where("lease_owner","=",e.owner)
    .where("lease_until",">",sql<Date>`clock_timestamp()`).executeTakeFirst();
  if(!fenced) throw new RooqxError("IDEMPOTENCY_IN_PROGRESS");
  return correction?"applied":"review";
}

/** Verified terminal import owned by the original refund scope, never a dispatch command.
 * Caller authenticates the import and owns the outer transaction. Definitive evidence may fence
 * an older observation worker; invalid finality or identifiers leave the refund unchanged.
 */
export async function importRefundEvidence(tx:RefundTx,s:RefundScope,refundId:string,
  evidence:Omit<RefundReversalEvidence,"owner"|"generation"|"outcome"> & {outcome:"succeeded"|"reversed"}):Promise<"applied"|"replayed"|"review"> {
  const payment=await lockedPayment(tx,s),rows=await lockedRefunds(tx,s),refund=rows.find(r=>r.id===refundId);
  if(!refund) invalid();
  const e=evidenceFields({...evidence,owner:generateUuidV7(),generation:refund.generation});
  if(!e.remoteId) invalid();
  if(e.accountId!==payment.account_id || e.accountId!==refund.account_id || e.captureId!==payment.capture_id ||
    e.reference!==refund.provider_ref || e.currency!==payment.currency || e.currency!==refund.currency ||
    e.amountMinor!==decodePgInt8(refund.amount_minor) || refund.remote_id!==null && refund.remote_id!==e.remoteId) return "review";
  if(evidence.outcome==="reversed" && (!["succeeded","reversed"].includes(refund.status) || refund.remote_id!==e.remoteId) ||
    evidence.outcome==="succeeded" && ["failed","reversed"].includes(refund.status)) return "review";
  await importRemoteLock(tx,s,refund.account_id,e.remoteId);
  const owner=await tx.db.selectFrom("refunds").select("id").where("project_id","=",s.projectId)
    .where("environment","=",s.environment).where("account_id","=",refund.account_id).where("remote_id","=",e.remoteId).executeTakeFirst();
  if(owner && owner.id!==refund.id) return "review";
  const now=await tx.readClockTimestamp();
  const lease={owner:generateUuidV7(),generation:encodePgInt8(decodePgInt8(refund.generation)+1n)};
  // Only an authoritative terminal fact can supersede a send/read lease. An old worker may
  // append stale evidence, but cannot erase this result or acquire another first send.
  await tx.db.updateTable("refunds").set({generation:lease.generation,lease_owner:lease.owner,
    lease_until:new Date(now.getTime()+60000)}).where("id","=",refund.id).execute();
  const supplied={...e,...lease,remoteId:e.remoteId};
  const result=evidence.outcome==="reversed"?
    await recordRefundReversal(tx,s,refund.id,{...supplied,outcome:"reversed"}):
    await observeRefund(tx,s,refund.id,{...supplied,outcome:"succeeded"});
  return result==="stale"?"review":result;
}

async function importRemoteLock(tx:RefundTx,s:RefundScope,accountId:string,remoteId:string) {
  const key=JSON.stringify(["rqxp:refund-remote",tx.schema,s.projectId,s.environment,accountId,remoteId]);
  await sql`select pg_advisory_xact_lock(hashtextextended(${key},0))`.execute(tx.db);
}

/** Original immutable terms and known committed first-send lease for trusted adapter wiring. */
export interface RefundDispatchTerms {
  readonly route:PaymentRoute;
  readonly binding:MerchantBinding;
  readonly claim:RefundClaim;
}
/** Resolve credentials for the stored method, region and version. Connect must
 * wire the adapter's own authorization (including Paystack's durable consumer), never send itself.
 */
export type ResolveRefundDispatch = (terms:Readonly<RefundDispatchTerms>)=>Promise<{
  apiVersion:string;region:string;method:PaymentMethod;
  connect(request:RequestFor<"createRefund">,terms:Readonly<RefundDispatchTerms>):Promise<Pick<ProviderAdapter,"scope"|"createRefund">>;
}>;

/** Trusted worker entry: obtain one first-send claim, persist scoped wire identity, then dispatch.
 * A repeat is observation-only through the existing repair coordinator. No replay is authorized
 * even during Stripe's cache window: the frozen Stripe adapter accepts firstDispatch only.
 */
export async function dispatchRefund(db:DatabaseClient<DatabaseSchema>,input:RefundScope,refundId:string,resolve:ResolveRefundDispatch):Promise<Refund> {
  const scope=scopeSnapshot(input);assertUuidV7(refundId);
  async function committed<T>(work:(tx:RefundTx)=>Promise<T>):Promise<T> {
    const result=await runTransaction(db,work);
    if(result.status!=="committed") throw result.error;
    return result.value;
  }
  const admission=await committed(async tx=>{
    const payment=await lockedPayment(tx,scope);
    const row=await refundQuery(tx,scope).where("id","=",refundId).executeTakeFirst();
    if(!row) invalid();
    // Do not consume an observation generation merely by replaying creation.
    if(row.status!=="pending" || row.sent_at!==null) return {row};
    const binding=await historicalPaymentBinding(tx,scope,scope.paymentId);
    const route=await originalRoute(tx,payment,binding);
    if(!route) {
      await scheduleRefundRead(tx,scope,refundId,{generation:row.generation,review:true,localOnly:true,nextAt:await tx.readClockTimestamp()});
      return {row};
    }
    const claim=await claimRefund(tx,scope,refundId);
    return {row:claim.refund,claim,binding,route};
  });
  const {row,claim,binding,route}=admission;
  if(!claim || !binding || claim.kind!=="dispatch" || !claim.lease) return row;
  const lease=claim.lease;
  const terms={binding,claim,route};
  const readRow=()=>committed(async tx=>refundQuery(tx,scope).where("id","=",refundId).executeTakeFirstOrThrow());
  const inconclusive=async (review:boolean)=>{
    await committed(async tx=>{
      const now=await tx.readClockTimestamp();
      await scheduleRefundRead(tx,scope,refundId,{...lease,review,localOnly:false,nextAt:new Date(now.getTime()+60000)});
    });
    return readRow();
  };
  if(!isSupportedCurrency(row.currency)) return inconclusive(true);
  let request:RequestFor<"createRefund">;
  let adapter:Pick<ProviderAdapter,"scope"|"createRefund">;
  try {
    const resolved=await resolve(structuredClone(terms));
    if(!sameRoute(route,resolved)) return inconclusive(true);
    const base={provider:binding.provider,merchantRef:binding.merchantRef,environment:binding.environment,
      ...route,operation:"createRefund" as const,
      reference:row.provider_ref,operationId:row.id,originalChargeId:claim.captureId,
      amount:createCanonicalMoney(decodePgInt8(row.amount_minor),row.currency)};
    const wire=encodeProviderAmount(binding.provider,"refund",base.amount);
    if(binding.provider==="stripe"){
      const keyed={...base,providerRequestKey:row.provider_ref};
      request={...keyed,requestDigest:stripeRequestDigest(keyed)};
    } else if(binding.provider==="paystack"){
      const body=JSON.stringify({transaction:claim.captureId,amount:Number(wire),currency:row.currency,reference:row.provider_ref});
      request={...base,requestDigest:paystackRequestDigest(base,"POST","/refund",body)};
    } else {
      request=base;
    }
    // Commit the exact wire identity while the first generation is still current, before even
    // connecting a mutation-capable adapter. Recovery never re-plans or remints this identity.
    await committed(async tx=>{
      const payment=await lockedPayment(tx,scope);
      const history=await lockedRefunds(tx,scope),current=history.find(r=>r.id===refundId);
      const now=await tx.readClockTimestamp();
      if(!current || current.status!=="sending" || current.generation!==lease.generation || current.lease_owner!==lease.owner ||
        !current.lease_until || current.lease_until<=now || payment.dispute_status!=="none" ||
        !safeRefundHistory(payment,history) || await blockedPayment(tx,scope)) throw new RooqxError("OUTCOME_UNKNOWN");
      const merchant=await tx.db.selectFrom("merchant_provider_accounts").select("id").where("project_id","=",scope.projectId)
        .where("environment","=",scope.environment).where("id","=",binding.accountId).where("verified_at","is not",null)
        .where("disabled_at","is",null).executeTakeFirst();
      if(!merchant) invalid();
      await tx.db.insertInto("payment_events").values({id:generateUuidV7(),...scopeColumns(scope),account_id:binding.accountId,
        payment_id:scope.paymentId,refund_id:refundId,case_id:null,fact_key:JSON.stringify(["refund",2,"dispatch",refundId]),
        kind:"refund_dispatch",source:"refunds",correlation_id:lease.owner,observed_at:now,
        facts:JSON.stringify({...request,amount:{currency:row.currency,amountMinor:row.amount_minor},wireAmount:wire})}).execute();
    });
    adapter=await resolved.connect(structuredClone(request),structuredClone(terms));
    if(adapter.scope.provider!==request.provider || adapter.scope.merchantRef!==request.merchantRef ||
      adapter.scope.environment!==request.environment || adapter.scope.apiVersion!==request.apiVersion) return inconclusive(true);
    if(!await committed(async tx=>{
      // Connection setup may wait. Re-admit under the same customer/payment/refund locks
      // rather than relying on a lease granted before a dispute or account disablement.
      const payment=await lockedPayment(tx,scope,false);
      const history=await lockedRefunds(tx,scope),current=history.find(r=>r.id===refundId);
      if(!current) invalid();
      const cases=await lockedReviewCases(tx,scope);
      const blocked=await blockedPayment(tx,scope);
      const dispatchKey=JSON.stringify(["refund",2,"dispatch",refundId]);
      const expectedFacts=JSON.stringify({...request,amount:{currency:row.currency,amountMinor:row.amount_minor},
        wireAmount:encodeProviderAmount(binding.provider,"refund",request.amount)});
      const stored=await tx.db.selectFrom("payment_events").select("id").where("project_id","=",scope.projectId)
        .where("environment","=",scope.environment).where("customer_id","=",scope.customerId)
        .where("payment_id","=",scope.paymentId).where("refund_id","=",refundId).where("account_id","=",binding.accountId)
        .where("fact_key","=",dispatchKey).where("correlation_id","=",lease.owner)
        .where(sql<boolean>`facts = ${expectedFacts}::jsonb`).executeTakeFirst();
      // Runtime has read-only merchant privileges; read eligibility last, before the final clock.
      const merchant=await tx.db.selectFrom("merchant_provider_accounts").selectAll()
        .where("project_id","=",scope.projectId).where("environment","=",scope.environment)
        .where("id","=",binding.accountId).executeTakeFirst();
      const now=await tx.readClockTimestamp();
      const owns=current.generation===lease.generation && current.lease_owner===lease.owner;
      const active=owns && current.lease_until!==null && current.lease_until>now;
      const eligible=active && current.status==="sending" && current.sent_at!==null && current.remote_id===null &&
        current.account_id===binding.accountId && current.provider_ref===request.reference &&
        current.amount_minor===row.amount_minor && current.currency===row.currency &&
        payment.status==="succeeded" && payment.captured_at!==null && payment.capture_id===request.originalChargeId &&
        payment.account_id===binding.accountId && payment.currency===current.currency && payment.dispute_status==="none" &&
        safeRefundHistory(payment,history) && !blocked && !!stored && !!merchant &&
        merchant.provider===binding.provider && merchant.merchant_ref===binding.merchantRef &&
        merchant.verified_at!==null && merchant.disabled_at===null;
      if(eligible) return true;
      // No send occurred through this claim, but keep capacity held: we cannot mint another
      // first-send authority. A successor's lease and projection must remain untouched.
      const eventId=generateUuidV7();
      const incident=active?await ensureReview(tx,scope,current,now,eventId,cases):undefined;
      if(active && current.status==="sending") {
        await tx.db.updateTable("refunds").set({status:"needs_attention",lease_owner:null,lease_until:null,
          next_reconcile_at:now,last_error_code:"verification_required"}).where("id","=",refundId).execute();
        await enqueueRefundHook(tx,scope,current,eventId,now,true,incident);
      }
      await tx.db.insertInto("payment_events").values({id:eventId,...scopeColumns(scope),account_id:current.account_id,
        payment_id:scope.paymentId,refund_id:refundId,case_id:incident?.id??null,
        fact_key:JSON.stringify(["refund",2,"dispatch_denied",refundId,lease.generation]),kind:"refund_dispatch_denied",
        source:"refunds",correlation_id:lease.owner,observed_at:now,
        facts:JSON.stringify({generation:lease.generation,reason:active?"eligibility_changed":"lease_lost"})}).execute();
      await audit(tx,scope,refundId,"refund.dispatch.denied","refund-dispatch",eventId);
      return false;
    })) return readRow();
  } catch { return inconclusive(true); }
  let result;
  try { result=await adapter.createRefund(request); }
  catch { return inconclusive(binding.provider!=="paystack"); }
  if(result.observations.length!==1 || result.reviewRequired) return inconclusive(true);
  const proof=correlateObservation(result.observations[0]!,request);
  if(proof.source==="verified_webhook" || !proof.ids.refund || !proof.amount ||
    proof.outcome==="verified_reversal" || proof.outcome==="mismatch" || proof.outcome==="unknown") return inconclusive(true);
  const outcome={verified_success:"succeeded",rejected:"failed",pending:"processing",action_required:"needs_attention"} as const;
  const verifiedOutcome=outcome[proof.outcome];
  // The adapter has correlated the individual refund, not merely an equal amount against the charge.
  await committed(tx=>observeRefund(tx,scope,refundId,{...lease,factKey:generateUuidV7(),outcome:verifiedOutcome,
    accountId:binding.accountId,captureId:claim.captureId,reference:row.provider_ref,amountMinor:proof.amount!.amountMinor,
    currency:row.currency,remoteId:proof.ids.refund!,actorRef:"refund-dispatch"}));
  return readRow();
}
