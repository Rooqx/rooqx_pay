/** Durable payment cases. Verified I/O and host authorization finish before the financial transaction. */
import { createHash } from "node:crypto";
import { sql, type Selectable } from "kysely";
import { RooqxError } from "../../foundation/errors";
import type { DatabaseClient } from "../../infra/database/client";
import type { AdjustmentCasesTable, DatabaseSchema } from "../../infra/database/schema";
import { runTransaction } from "../../infra/database/transaction";
import { assertUuidV7, generateUuidV7 } from "../../infra/database/uuid";
import { encodePgInt8 } from "../../infra/database/codecs";
import { lockCustomer, scopeColumns, type CheckoutTx } from "../checkout/orders";
import { setPurchaseHold, purchaseAssessmentNeedsReview } from "../credits/purchase";
import { appendFact } from "./records";
import { caseFactKey, caseTransition, type CaseState } from "./case-policy";
import { caseEvidenceSchema, caseScopeSchema, caseResolutionSchema, parseCaseInput, type CaseScope, type CaseEvidence, type CaseResolution, type NormalizedCaseEvidence } from "./case-input";
import { applyCaseAdjustment } from "../settlement";
export type { CaseScope, CaseEvidence, CaseResolution } from "./case-input";
/** Authenticated host decision, reevaluated for every operation including exact replays.
 * Import permission includes verifying the referenced evidence outside the transaction.
 */
export type AuthorizeCase=(operation:"get"|"list"|"timeline"|"import"|"check"|"claim"|"resolve",scope:Readonly<CaseScope>,detail:unknown)=>Promise<boolean>;
export type PaymentCase=Selectable<AdjustmentCasesTable>;
function invalid():never {throw new RooqxError("VALIDATION_ERROR");}
function cases(tx:CheckoutTx,s:CaseScope) {
  return tx.db.selectFrom("adjustment_cases").selectAll().where("project_id","=",s.projectId)
    .where("environment","=",s.environment).where("customer_id","=",s.customerId).where("payment_id","=",s.paymentId);
}
async function locked(tx:CheckoutTx,s:CaseScope) {
  await lockCustomer(tx,s);
  const payment=await tx.db.selectFrom("payments").selectAll().where("project_id","=",s.projectId)
    .where("environment","=",s.environment).where("customer_id","=",s.customerId).where("id","=",s.paymentId)
    .forUpdate().executeTakeFirst();
  if(!payment) invalid();
  // Refund reservation and dispatch use this same parent before dependent totals.
  await tx.db.selectFrom("refunds").select("id").where("project_id","=",s.projectId).where("environment","=",s.environment)
    .where("customer_id","=",s.customerId).where("payment_id","=",s.paymentId).orderBy("id").forUpdate().execute();
  const rows=await cases(tx,s).orderBy("id").forUpdate().execute();
  return {payment,rows};
}
async function audit(tx:CheckoutTx,s:CaseScope,caseId:string,actor:string,action:string,eventId:string) {
  await tx.db.insertInto("audit_logs").values({id:generateUuidV7(),project_id:s.projectId,environment:s.environment,
    action,actor_ref:actor,resource_ref:caseId,command_ref:null,correlation_id:eventId,reason_code:null,outcome:"recorded"}).execute();
}
/** Reconciles only case-owned purchase eligibility after the caller updates case state.
 * Caller holds the customer, payment and case prefix. History proves ownership without taking
 * over an operator hold; eligibility events describe actual changes, not repeated observations.
 */
async function reconcilePurchaseHold(tx:CheckoutTx,s:CaseScope,eventId:string):Promise<void> {
  const unresolved=await cases(tx,s).where("resolution","is",null).executeTakeFirst();
  const lot=await tx.db.selectFrom("credit_buckets").select(["id","held_at"])
    .where("project_id","=",s.projectId).where("environment","=",s.environment).where("customer_id","=",s.customerId)
    .where("payment_id","=",s.paymentId).orderBy("id").forUpdate().executeTakeFirst();
  if(!lot || (lot.held_at!==null)===!!unresolved) return;
  if(lot.held_at!==null) {
    const latest=await tx.db.selectFrom("payment_events").select(["kind","source",sql<string|null>`facts->>'reason'`.as("reason")])
      .where("project_id","=",s.projectId).where("environment","=",s.environment).where("customer_id","=",s.customerId)
      .where("payment_id","=",s.paymentId).where("kind","in",["credit_hold","credit_release"])
      .where(sql<string>`facts->>'bucketId'`,"=",lot.id).orderBy("observed_at","desc").orderBy("created_at","desc").orderBy("id","desc").executeTakeFirst();
    if(latest?.kind!=="credit_hold" || latest.source!=="credits" || latest.reason!=="payment-case") return;
    // Earlier writers repeated hold facts without changing held_at. Accept their original
    // case-owned anchor, but never clear a later unrecorded/operator hold by timestamp guess.
    const anchor=await tx.db.selectFrom("payment_events as e").innerJoin("credit_buckets as b",join=>join
      .onRef("b.payment_id","=","e.payment_id").onRef("b.project_id","=","e.project_id")
      .onRef("b.environment","=","e.environment").onRef("b.customer_id","=","e.customer_id"))
      .select("e.id").where("b.id","=",lot.id).where("e.project_id","=",s.projectId).where("e.environment","=",s.environment)
      .where("e.customer_id","=",s.customerId).where("e.payment_id","=",s.paymentId).where("e.kind","=","credit_hold")
      .where("e.source","=","credits").where(sql<string>`e.facts->>'reason'`,"=","payment-case")
      .where(sql<string>`e.facts->>'bucketId'`,"=",lot.id).whereRef("e.observed_at","=","b.held_at").executeTakeFirst();
    if(!anchor) return;
  }
  await setPurchaseHold(tx,{...s,groupId:eventId,reason:"payment-case"},s.paymentId,!!unresolved);
}

/** Authorizes reads/imports independently; exposes no provider mutation or network capability. */
export function createCaseService(db:DatabaseClient<DatabaseSchema>,authorize:AuthorizeCase) {
  async function access(operation:Parameters<AuthorizeCase>[0],input:CaseScope,detail?:unknown) {
    const s=parseCaseInput(caseScopeSchema,input);
    if(await authorize(operation,Object.freeze({...s}),structuredClone(detail))!==true) invalid();
    return s;
  }
  async function committed<T>(work:(tx:CheckoutTx)=>Promise<T>) {
    const result=await runTransaction(db,work);
    if(result.status!=="committed") throw result.error;
    return result.value;
  }
  return {
    /** Reads one case in its exact original payment scope. */
    async get(input:CaseScope,caseId:string) {
      const s=await access("get",input,caseId);assertUuidV7(caseId);
      return committed(async tx=>{await locked(tx,s);const row=await cases(tx,s).where("id","=",caseId).executeTakeFirst();if(!row) invalid();return row;});
    },
    /** Includes all unresolved cases and optional recent closed cases, without a lossy page cap.
     * Use overlapping since windows; transition keys deduplicate subsequent imports.
     */
    async list(input:CaseScope,since?:Date) {
      const s=await access("list",input,since);
      if(since!==undefined && (!(since instanceof Date) || !Number.isFinite(since.getTime()))) invalid();
      const sinceCopy=since===undefined?undefined:new Date(since);
      return committed(async tx=>{
        await locked(tx,s);
        const rows=await cases(tx,s).orderBy("id").execute();
        if(!sinceCopy) return rows;
        const recent=await tx.db.selectFrom("payment_events").select("case_id").where("project_id","=",s.projectId)
          .where("environment","=",s.environment).where("payment_id","=",s.paymentId).where("customer_id","=",s.customerId)
          .where("created_at",">=",sinceCopy).execute();
        const ids=new Set(recent.map(r=>r.case_id));
        return rows.filter(r=>r.resolution===null || r.created_at>=sinceCopy || ids.has(r.id));
      });
    },
    /** Returns the append-only case timeline, separate from internal mismatch or surplus evidence. */
    async timeline(input:CaseScope,caseId:string) {
      const s=await access("timeline",input,caseId);assertUuidV7(caseId);
      return committed(async tx=>{
        await locked(tx,s);
        if(!await cases(tx,s).where("id","=",caseId).executeTakeFirst()) invalid();
        return tx.db.selectFrom("payment_events").selectAll().where("project_id","=",s.projectId)
          .where("environment","=",s.environment).where("customer_id","=",s.customerId).where("payment_id","=",s.paymentId)
          .where("case_id","=",caseId).orderBy("created_at").orderBy("id").execute();
      });
    },
    /** Operator fallback for incomplete provider coverage. Deadline remains visible during outages. */
    async check(input:CaseScope,caseId:string) {
      const s=await access("check",input,caseId);assertUuidV7(caseId);
      return committed(async tx=>{
        const {rows}=await locked(tx,s), row=rows.find(c=>c.id===caseId);if(!row) invalid();
        const now=await tx.readClockTimestamp();
        await audit(tx,s,row.id,"case-operator","case.operator_check",generateUuidV7());
        return {case:row,operatorCheckRequired:true as const,overdue:row.resolution===null && row.deadline<=now,
          instruction:"Verify the original merchant and capture using provider records; import only verified facts with an evidence reference."};
      });
    },
    /** Claims observation-only work for 60 seconds. Expiry never implies a final case outcome. */
    async claim(input:CaseScope,caseId:string) {
      const s=await access("claim",input,caseId);assertUuidV7(caseId);
      return committed(tx=>claimCase(tx,s,caseId));
    },
    /** Records a reviewed surplus or internal-mismatch disposition without changing captured
     * money, receipts or grants. Financial and credit-baseline cases use their own recovery owners.
     */
    async resolve(input:CaseScope,caseId:string,resolution:CaseResolution) {
      const copy=structuredClone(resolution),s=await access("resolve",input,{caseId,resolution:copy});
      assertUuidV7(caseId);
      const r=parseCaseInput(caseResolutionSchema,copy);
      return committed(async tx=>{
        const {payment,rows}=await locked(tx,s),row=rows.find(c=>c.id===caseId);
        if(!row || !["surplus_payment","observation_mismatch","merchant_scope_mismatch",
          "remote_identity_conflict","target_ownership_mismatch"].includes(row.kind) ||
          (row.kind==="surplus_payment")!==(r.disposition==="accepted_no_fulfillment")) invalid();
        const key=JSON.stringify(["case-resolution",caseId,r.revision]);
        const digest=createHash("sha256").update(JSON.stringify(r)).digest("hex");
        const history=await tx.db.selectFrom("payment_events").selectAll().where("project_id","=",s.projectId)
          .where("environment","=",s.environment).where("customer_id","=",s.customerId).where("payment_id","=",s.paymentId)
          .where("case_id","=",row.id).where("kind","=","case_resolution").execute();
        const prior=history.find(f=>f.fact_key===key),now=await tx.readClockTimestamp(),eventId=generateUuidV7();
        if(prior) {
          if((prior.facts as {digest:string}).digest!==digest) throw new RooqxError("IDEMPOTENCY_CONFLICT");
          await audit(tx,s,row.id,r.actorRef,"case.resolution_replay",eventId);return row;
        }
        const stale=history.some(f=>BigInt((f.facts as {revision:string}).revision)>BigInt(r.revision));
        const unsafe=!stale && await purchaseAssessmentNeedsReview(tx,s,payment.id);
        const updated=stale?row:await tx.db.updateTable("adjustment_cases").set({state:unsafe?"review":"resolved",resolution:unsafe?null:r.disposition,
          next_reconcile_at:unsafe?now:null,last_error_code:unsafe?"OUTCOME_UNKNOWN":null,
          lease_owner:null,lease_until:null,generation:encodePgInt8(BigInt(row.generation)+1n)})
          .where("id","=",row.id).returningAll().executeTakeFirstOrThrow();
        if(!stale) await reconcilePurchaseHold(tx,s,eventId);
        await appendFact(tx,payment,{key,kind:"case_resolution",source:"operator",at:now,correlationId:eventId,caseId:row.id,
          facts:{...r,digest,stale,resultState:updated.state,resultResolution:updated.resolution}});
        await audit(tx,s,row.id,r.actorRef,"case.resolve",eventId);
        if(!stale) await tx.db.insertInto("hook_deliveries").values({id:generateUuidV7(),project_id:s.projectId,environment:s.environment,
          event_key:`case-resolution:${eventId}`,destination:r.destination,delivery_key:generateUuidV7(),receipt_id:null,state:"pending",
          next_reconcile_at:now,envelope:JSON.stringify({version:1,kind:"onPaymentCaseChanged",caseId:row.id,paymentId:s.paymentId,
            customerId:s.customerId,state:updated.state,resolution:updated.resolution})}).execute();
        return updated;
      });
    },
    /** Imports a verified transition atomically with holds, corrections, audit and outbox.
     * Reuse providerId/revision on retry. Contrary duplicate content is retained for review.
     * A reviewed correction is an operator operation, never authority to send money.
     */
    async import(input:CaseScope,evidence:CaseEvidence) {
      // Own approved intent before an asynchronous authorizer can yield to its caller.
      const copy=structuredClone(evidence),s=await access("import",input,copy);
      const e=parseCaseInput(caseEvidenceSchema,copy);
      if(!validTransition(e)) invalid();
      return committed(tx=>importCaseTx(tx,s,e));
    }
  };
}

/** Shared transaction-bound Task 030 claim; callers establish their own authority. */
export async function claimCase(tx:CheckoutTx,s:CaseScope,caseId:string,openOnly=false) {

  const {rows}=await locked(tx,s),row=rows.find(c=>c.id===caseId);if(!row) invalid();
  const now=await tx.readClockTimestamp();
  if(openOnly && row.resolution!==null || row.lease_owner!==null && row.lease_until!==null && row.lease_until>now) return {kind:"busy" as const,case:row};
  const updated=await tx.db.updateTable("adjustment_cases").set({lease_owner:generateUuidV7(),
    generation:encodePgInt8(BigInt(row.generation)+1n),lease_until:new Date(now.getTime()+60000),last_admitted_at:now,
    attempts:row.attempts+1}).where("id","=",row.id).returningAll().executeTakeFirstOrThrow();
  return {kind:"observe" as const,case:updated};
}
function validTransition(e:NormalizedCaseEvidence) {
  return !(e.reviewed && e.source!=="operator" || e.state!=="open" && e.state!=="review" && e.resolution===null);
}
/** Explicit unsupported case lookup; local reminders and transport outages do not negate it. */
export const caseHistoryLookupUnsupported="history_lookup_unsupported";
const blockedEvidence=Symbol("blocked case evidence"),deferredEvidence=Symbol("deferred case evidence");

/** Shared financial operation. Recovery never persists a conflicting/stale revision as accepted. */
async function importCaseTx(tx:CheckoutTx,s:CaseScope,e:NormalizedCaseEvidence,mode:"public"|"page"|"claim"="public",pageLookupAvailable=true) {
  function reject():never {if(mode!=="public") throw blockedEvidence;return invalid();}
  if(!validTransition(e)) reject();

  const {payment:p,rows}=await locked(tx,s);
  const merchant=await tx.db.selectFrom("merchant_provider_accounts").selectAll().where("project_id","=",s.projectId)
    .where("environment","=",s.environment).where("id","=",p.account_id).executeTakeFirstOrThrow();
  if(p.status!=="succeeded" || p.capture_id===null || p.capture_id!==e.captureId || p.account_id!==e.accountId ||
    merchant.merchant_ref!==e.merchantRef || merchant.provider!==e.provider || p.currency!==e.currency) reject();
  // Scope the remote ID to merchant and kind. Different customers cannot claim it concurrently.
  await sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["case",tx.schema,s.projectId,s.environment,p.account_id,e.kind,e.providerId])},0))`.execute(tx.db);
  const existing=await tx.db.selectFrom("adjustment_cases").selectAll().where("project_id","=",s.projectId)
    .where("environment","=",s.environment).where("account_id","=",p.account_id).where("kind","=",e.kind)
    .where("case_ref","=",e.providerId).executeTakeFirst();
  if(existing && (existing.payment_id!==p.id || existing.customer_id!==s.customerId)) reject();
  const now=await tx.readClockTimestamp(),eventId=generateUuidV7();
  if(e.verifiedAt>now) reject();
  const key=caseFactKey(e.kind,e.providerId,e.revision);
  const facts={...e,amountMinor:e.amountMinor.toString(),verifiedAt:e.verifiedAt.toISOString(),deadline:e.deadline.toISOString(),
    nextCheck:e.nextCheck.toISOString(),lease:undefined};
  // Retrieval timestamps, poll schedules and evidence locations change across overlapping
  // reads. Only a change in the authoritative case content conflicts with a revision.
  const digest=createHash("sha256").update(JSON.stringify([e.kind,e.providerId,e.revision,e.accountId,
    e.merchantRef,e.provider,e.captureId,e.amountMinor.toString(),e.currency,e.state,e.deadline.toISOString(),
    e.assignedTo,e.resolution,e.reviewed,e.localRefundId??null,e.refundReference??null])).digest("hex");
  const history=await tx.db.selectFrom("payment_events").selectAll().where("project_id","=",s.projectId)
    .where("environment","=",s.environment).where("account_id","=",p.account_id).where("payment_id","=",p.id)
    .where("kind","in",["case_transition","case_loss_confirmed"]).execute();
  const prior=history.find(f=>f.fact_key===key);
  const content=(value:unknown)=>value as {digest?:string;revision?:string;resultState?:CaseState;stale?:boolean};
  if(mode==="claim" && (!existing || !e.lease || existing.lease_owner!==e.lease.owner ||
    existing.generation!==e.lease.generation || !existing.lease_until || existing.lease_until<=now))
    throw deferredEvidence;
  if(prior && content(prior.facts).digest===digest) {
    await audit(tx,s,existing!.id,e.actorRef,"case.replay",eventId);
    if(mode==="claim" && existing!.lease_until!<=await tx.readClockTimestamp()) throw new RooqxError("IDEMPOTENCY_IN_PROGRESS");
    return {case:existing!,outcome:"replayed" as const};
  }
  const conflict=prior!==undefined || !!existing && (existing.amount_minor!==e.amountMinor.toString() || existing.currency!==e.currency);
  const unclaimedLookup=e.source==="lookup" && !!existing && !e.lease;
  const active=!unclaimedLookup && (!e.lease || !!existing && existing.lease_owner===e.lease.owner && existing.generation===e.lease.generation &&
    existing.lease_until!==null && existing.lease_until>now);
  const previousFacts=history.filter(h=>h.case_id===existing?.id && !content(h.facts).stale);
  const latest=previousFacts.reduce((n,h)=>BigInt(content(h.facts).revision??"0")>n?BigInt(content(h.facts).revision??"0"):n,-1n);
  const olderRevision=BigInt(e.revision)<latest;
  const stale=!active || olderRevision;
  if(mode!=="public") {
    if(conflict || mode==="page" && existing?.resolution!=null) throw blockedEvidence;
    // Exact known replays were accepted above. On a qualified history page, an
    // unseen older revision cannot become newer by retrying the fixed snapshot.
    // Keep it blocked, not applied or skipped, once any live claim has ended.
    // A newer unclaimed revision instead needs a supported case-specific read.
    if(mode==="page" && unclaimedLookup && existing && existing.resolution===null &&
      !(existing.lease_owner && existing.lease_until && existing.lease_until>now) &&
      (olderRevision || BigInt(e.revision)>latest &&
        (!pageLookupAvailable || existing.last_error_code===caseHistoryLookupUnsupported))) throw blockedEvidence;
    if(stale) throw deferredEvidence;
  }
  let state:CaseState=conflict?"review":caseTransition((existing?.state??"open") as CaseState,e.state,e.reviewed);
  // An assessed reversal needs a reviewed credit baseline; keep it blocked, with paid history intact.
  const hadLoss=existing?.state==="lost" || history.some(h=>h.case_id===existing?.id &&
    (h.kind==="case_loss_confirmed" || content(h.facts).resultState==="lost") && !content(h.facts).stale);
  const correction=e.kind!=="external_refund" && hadLoss && e.state==="won";
  if(correction) state="review";
  let row=existing;
  if(!row) {
    if(!active) reject();
    row=await tx.db.insertInto("adjustment_cases").values({id:generateUuidV7(),...scopeColumns(s),account_id:p.account_id,
      payment_id:p.id,case_ref:e.providerId,kind:e.kind,amount_minor:encodePgInt8(e.amountMinor),currency:e.currency,
      state:"open",assigned_to:e.assignedTo,deadline:e.deadline,next_reconcile_at:e.nextCheck,resolution:null})
      .returningAll().executeTakeFirstOrThrow();
    rows.push(row);
  }
  if(stale) state=row.state as CaseState;
  const actualKey=prior?JSON.stringify([key,"conflict",digest,active?null:e.lease]):
    stale?JSON.stringify([key,"stale",digest,e.lease??null]):key;
  const seen=await tx.db.selectFrom("payment_events").select("id").where("project_id","=",s.projectId)
    .where("environment","=",s.environment).where("account_id","=",p.account_id).where("fact_key","=",actualKey).executeTakeFirst();
  if(seen) return {case:row,outcome:"replayed" as const};
  const lateOpen=!!existing && (existing.state==="won" || existing.state==="lost") && e.state==="open" && !conflict;
  if(mode!=="public" && lateOpen) throw deferredEvidence;
  if(!stale && !lateOpen) {
    const result=await applyCaseAdjustment(tx,s,p,row,e,state,eventId,now,!conflict);
    if(result.review) state="review";
    const final=state==="won" || state==="lost";
    row=await tx.db.updateTable("adjustment_cases").set({state,assigned_to:e.assignedTo,
      deadline:e.deadline,resolution:final?e.resolution:null,next_reconcile_at:final?null:e.nextCheck,
      lease_owner:null,lease_until:null,generation:encodePgInt8(BigInt(row.generation)+1n),
      last_error_code:correction?"OUTCOME_UNKNOWN":result.review?"VALIDATION_ERROR":null})
      .where("id","=",row.id).returningAll().executeTakeFirstOrThrow();
    const projected=rows.map(c=>c.id===row!.id?row!:c);
    const disputed=projected.filter(c=>c.kind==="dispute" || c.kind==="chargeback");
    const disputeStatus=disputed.some(c=>c.resolution===null)?"open":disputed.some(c=>c.state==="lost")?"lost":"none";
    await tx.db.updateTable("payments").set({dispute_status:disputeStatus}).where("id","=",p.id).execute();
    await reconcilePurchaseHold(tx,s,eventId);
  }
  await appendFact(tx,p,{key:actualKey,kind:"case_transition",source:e.source,at:now,correlationId:eventId,caseId:row.id,
    facts:{...facts,digest,stale,conflict,resultState:row.state,correctionReview:correction}});
  await audit(tx,s,row.id,e.actorRef,stale?"case.stale":"case.import",eventId);
  if(!stale) await tx.db.insertInto("hook_deliveries").values({id:generateUuidV7(),project_id:s.projectId,environment:s.environment,
    event_key:`case-transition:${eventId}`,destination:e.destination,delivery_key:generateUuidV7(),receipt_id:null,
    state:"pending",next_reconcile_at:now,envelope:JSON.stringify({version:1,kind:"onPaymentCaseChanged",caseId:row.id,
      paymentId:p.id,customerId:s.customerId,state:row.state,deadline:row.deadline.toISOString()})}).execute();
  // A lot lock or database pause can outlive the admission lease. The customer lock
  // excludes a replacement worker here, but expiry must still roll back all effects.
  if(!stale && e.lease && existing?.lease_until && existing.lease_until<=await tx.readClockTimestamp())
    throw new RooqxError("IDEMPOTENCY_IN_PROGRESS");
  return {case:row,outcome:stale?"stale" as const:conflict?"conflict" as const:"applied" as const};
}

/** Only qualified lookup evidence, scoped by the caller to the original local capture.
 * A page without a case-specific lookup cannot advance a new unclaimed revision.
 */
export async function importRecoveryCase(tx:CheckoutTx,s:CaseScope,input:CaseEvidence,mode:"page"|"claim",pageLookupAvailable=true):
Promise<"applied"|"replayed"|"deferred"|"blocked"> {
  const parsed=caseEvidenceSchema.safeParse(input);
  if(!parsed.success || parsed.data.source!=="lookup" || parsed.data.reviewed ||
     (mode==="page" && parsed.data.lease!==undefined)) return "blocked";
  try {
    const result=await importCaseTx(tx,s,structuredClone(parsed.data),mode,pageLookupAvailable);
    return result.outcome==="applied" || result.outcome==="replayed"?result.outcome:"deferred";
  } catch(error) {
    if(error===blockedEvidence) return "blocked";
    if(error===deferredEvidence) return "deferred";
    throw error;
  }
}

/** Releases only the current observation authority; never infers a financial result. */
export async function deferCaseObservation(tx:CheckoutTx,s:CaseScope,caseId:string,
  lease:{owner:string;generation:string},error:string|null,delay:number) {
  const {rows}=await locked(tx,s),row=rows.find(c=>c.id===caseId);
  const now=await tx.readClockTimestamp();
  if(!row || row.lease_owner!==lease.owner || row.generation!==lease.generation ||
    !row.lease_until || row.lease_until<=now) return false;
  await tx.db.updateTable("adjustment_cases").set({lease_owner:null,lease_until:null,
    next_reconcile_at:row.resolution===null?new Date(Math.min(8_640_000_000_000_000,now.getTime()+delay)):null,last_error_code:error??row.last_error_code})
    .where("id","=",row.id).execute();
  return true;
}
