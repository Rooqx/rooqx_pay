import { randomInt } from "node:crypto";
import { originalRoute, sameRoute, type PaymentRoute } from "../../domain/payments/route";
import { RooqxError } from "../../foundation/errors";
import { observationSchedule } from "./policy";
import { claimRefund, scheduleRefundRead, type RefundScope } from "../../domain/refunds";
import { createCanonicalMoney, isSupportedCurrency, type CanonicalMoney } from "../../foundation/money";
import { correlateObservation, type ObservationExpectation, type PaymentMethod, type ProviderAdapter } from "../../infra/providers/contract";
import type { MerchantBinding } from "../../infra/vault/eligibility";
import { committed, type InboxDatabase, type InboxTx, type Completion } from "../webhooks/inbox";
import { applyRefundRead, type InboxBatch, type ReadInbox, type Reconciliation } from "../webhooks/processor";
import { observeResource } from "./observation";
import { withFence, type RepairLease } from "./leases";

/** Local identity and exact reserved amount, never amount or charge inferred from a notification. */
export interface RefundReadTerms {
  route:PaymentRoute|null;readable:boolean;
  target:RefundScope;refundId:string;binding:MerchantBinding;reference:string;captureId:string;
  amount:CanonicalMoney;originalAmount:CanonicalMoney;remoteId:string|null;generation:string;owner?:string;firstAt:number;followUpMs?:number;
}
/** Resolve a scoped, current read capability only. The original charge context must be retained. */
export type ResolveRefundReader=(terms:Readonly<RefundReadTerms>,budget:{deadline:number;signal:AbortSignal})=>
  Promise<Pick<ProviderAdapter,"scope"|"getRefund"> & {region:string;method:PaymentMethod;followUpMs?:number}>;

async function load(tx:InboxTx, target:RefundScope, refundId:string):Promise<RefundReadTerms|undefined> {
  const r=await tx.db.selectFrom("refunds").selectAll().where("project_id","=",target.projectId)
    .where("environment","=",target.environment).where("customer_id","=",target.customerId)
    .where("payment_id","=",target.paymentId).where("id","=",refundId).executeTakeFirst();
  if(!r) return;
  const p=await tx.db.selectFrom("payments").selectAll().where("project_id","=",target.projectId)
    .where("environment","=",target.environment).where("customer_id","=",target.customerId)
    .where("account_id","=",r.account_id).where("id","=",target.paymentId).executeTakeFirst();
  const a=await tx.db.selectFrom("merchant_provider_accounts").select(["provider","merchant_ref","verified_at","disabled_at"]).where("project_id","=",target.projectId)
    .where("environment","=",target.environment).where("id","=",r.account_id).executeTakeFirst();
  if(!p?.capture_id || !a || !isSupportedCurrency(r.currency) || p.currency!==r.currency) return;
  const route=await originalRoute(tx,p,{provider:a.provider,merchantRef:a.merchant_ref});
  return {target,refundId,route,readable:a.verified_at!==null && a.disabled_at===null,binding:{projectId:target.projectId,environment:target.environment,accountId:r.account_id,
    provider:a.provider,merchantRef:a.merchant_ref},reference:r.provider_ref,captureId:p.capture_id,
    amount:createCanonicalMoney(BigInt(r.amount_minor),r.currency),originalAmount:createCanonicalMoney(BigInt(p.amount_minor),r.currency),
    remoteId:r.remote_id,generation:r.generation,firstAt:(r.sent_at??r.created_at).getTime()};
}

/** Compose observation-only refund recovery for pull, cron and signed inbox hints.
 * Neither a missing refund nor an ambiguous external ID releases reserved capacity.
 */
export function createRefundCoordinator(db:InboxDatabase,resolve:ResolveRefundReader) {
  async function read(terms:RefundReadTerms,budget:{deadline:number;signal:AbortSignal},hint?:Parameters<ReadInbox>[0]["envelope"]["hints"][number]):Promise<Reconciliation> {
    if(budget.signal.aborted || Date.now()>=budget.deadline) return {kind:"retry"};
    if(!terms.route || !terms.readable) return {kind:"review"};
    // Flutterwave v3 cannot correlate an unknown refund by charge/amount or an unbound webhook ID.
    // Stripe metadata can prove the original request once a signed event names its resource.
    const remoteId=terms.remoteId??(terms.binding.provider==="stripe"?hint?.ids.refund:undefined);
    if(terms.binding.provider!=="paystack" && !remoteId) return {kind:"review"};
    const claim=await committed(db,tx=>claimRefund(tx,terms.target,terms.refundId,"observe"));
    if(!claim.lease || claim.kind==="busy" || claim.kind==="dispatch") return {kind:"retry"};
    terms.generation=claim.lease.generation;terms.owner=claim.lease.owner;
    if(claim.refund.account_id!==terms.binding.accountId || claim.refund.provider_ref!==terms.reference ||
      claim.captureId!==terms.captureId || claim.refund.remote_id!==terms.remoteId) return {kind:"review"};
    const adapter=await resolve(structuredClone(terms),budget);
    if(adapter.followUpMs!==undefined) {
      if(!Number.isSafeInteger(adapter.followUpMs) || adapter.followUpMs<=0 || adapter.followUpMs>365*86400000) return {kind:"review"};
      terms.followUpMs=adapter.followUpMs;
    }
    const scope={...adapter.scope};
    if(!sameRoute(terms.route,{apiVersion:scope.apiVersion,region:adapter.region,method:adapter.method}) ||
      scope.provider!==terms.binding.provider || scope.merchantRef!==terms.binding.merchantRef ||
      scope.environment!==terms.binding.environment || (hint && scope.apiVersion!==hint.apiVersion)) return {kind:"review"};
    if(budget.signal.aborted || Date.now()>=budget.deadline) return {kind:"retry"};
    const result=await adapter.getRefund({...scope,operation:"getRefund",operationId:terms.refundId,reference:terms.reference,amount:terms.amount,
      ...terms.route,originalChargeId:terms.captureId,...(remoteId?{resourceId:remoteId}:{})});
    if(result.observations.length!==1 || result.reviewRequired) return {kind:"review"};
    const proof=result.observations[0]!;
    const expected:ObservationExpectation={...scope,reference:terms.reference,resource:"refund",amount:terms.amount,
      ids:{charge:terms.captureId,...(remoteId?{refund:remoteId}:{})}};
    const verified=correlateObservation(proof,expected);
    if(proof.source!=="api_read" || verified.outcome==="mismatch" || verified.outcome==="unknown") return {kind:"review"};
    if(verified.outcome!=="verified_reversal" && verified.outcome!=="verified_success" && verified.outcome!=="rejected") return {kind:"retry"};
    if(!verified.ids.refund || !verified.amount) return {kind:"review"};
    return {kind:"refund",target:terms.target,refundId:terms.refundId,proof,expected,
      fact:{...claim.lease,factKey:"refund-read",accountId:terms.binding.accountId,captureId:terms.captureId,reference:terms.reference,
        amountMinor:terms.amount.amountMinor,currency:terms.amount.currency,remoteId:verified.ids.refund,
        outcome:verified.outcome==="verified_reversal"?"reversed":verified.outcome==="verified_success"?"succeeded":"failed",actorRef:"refund-repair"}};
  }
  async function schedule(tx:InboxTx,terms:RefundReadTerms,review:boolean,localOnly:boolean,retryAfterMs=0) {
    const now=(await tx.readClockTimestamp()).getTime();
    const plan=observationSchedule(Math.min(terms.firstAt,now),now,randomInt(0,30001),terms.followUpMs,retryAfterMs);
    return scheduleRefundRead(tx,terms.target,terms.refundId,{generation:terms.generation,
      ...(terms.owner?{owner:terms.owner}:{}),review,localOnly,nextAt:new Date(plan.providerAt)});
  }
  async function run(terms:RefundReadTerms,budget:{deadline:number;reserveMs:number;signal?:AbortSignal;job?:RepairLease},
    apply:(tx:InboxTx,result:Reconciliation,rateLimited:boolean)=>Promise<Completion|"stale">,hint?:Parameters<ReadInbox>[0]["envelope"]["hints"][number]) {
    return observeResource<Reconciliation>(db,terms.target,{accountId:terms.binding.accountId,kind:"refund",originalId:terms.refundId},
      budget,async context=>({kind:"verified",value:await read(terms,context,hint)}),async(tx,result)=>{
        const action=result.kind==="verified"?result.value:{kind:result.kind==="review"?"review":"retry"} as const;
        const completion=await apply(tx,action,result.kind==="rate_limited");
        if(completion==="review" || completion==="retry") await schedule(tx,terms,completion==="review",false,result.kind==="rate_limited"?result.retryAfterMs:0);
      });
  }
  return {
    /** Exact original reservation, resolved by trusted caller. No mutation-capable adapter is used. */
    async observe(target:RefundScope,refundId:string,budget:{deadline:number;reserveMs:number;signal?:AbortSignal;job?:RepairLease;reviewOnly?:boolean}) {
      const terms=await committed(db,tx=>load(tx,{...target},refundId));
      if(!terms) return "review";
      if(budget.signal?.aborted || Date.now()>=budget.deadline-budget.reserveMs) return "busy";
      const local=async(tx:InboxTx)=>{
        if(budget.signal?.aborted || Date.now()>=budget.deadline) throw new RooqxError("OUTCOME_UNKNOWN");
        const result=await schedule(tx,terms,false,true);
        if(budget.signal?.aborted || Date.now()>=budget.deadline) throw new RooqxError("OUTCOME_UNKNOWN");
        return result;
      };
      const reviewed=await (budget.job?withFence(db,[budget.job],local):committed(db,local));
      if(budget.reviewOnly) return reviewed?"review":"busy";
      const state:{completion:Completion;rateLimited:boolean}={completion:"retry",rateLimited:false};
      const result=await run(terms,budget,async(tx,action,rateLimited)=>{
        state.rateLimited=rateLimited;
        state.completion=action.kind==="refund"?await applyRefundRead(tx,{project_id:target.projectId,
          environment:target.environment,account_id:terms.binding.accountId},action):action.kind==="review"?"review":"retry";
        return state.completion;
      });
      return result==="busy"?(reviewed?"review":"busy"):state.rateLimited?"rate_limited":state.completion==="processed"?"applied":state.completion;
    },
    /** Securely correlate the hint to one scoped reservation and commit under the shared fences. */
    coordinate(job?:RepairLease):NonNullable<InboxBatch["coordinate"]> {
      return async(input,finish)=>{
        const hint=input.envelope.hints[0];
        const terms=hint?.resource==="refund" ? await committed(db,async tx=>{
          const rows=await tx.db.selectFrom("refunds").select(["id","customer_id","payment_id"])
            .where("project_id","=",input.scope.projectId).where("environment","=",input.scope.environment)
            .where("account_id","=",input.accountId).where(eb=>eb.or([eb("provider_ref","=",hint.reference),
              ...(hint.ids.refund?[eb("remote_id","=",hint.ids.refund)]:[])])).limit(2).execute();
          if(rows.length!==1) return;
          const r=rows[0]!;
          return load(tx,{projectId:input.scope.projectId,environment:input.scope.environment,customerId:r.customer_id,paymentId:r.payment_id},r.id);
        }):undefined;
        if(!terms) {
          const work=(tx:InboxTx)=>finish(tx,{kind:"retry"});
          return job?withFence(db,[job],work):committed(db,work);
        }
        const state:{completion:Completion|"stale"}={completion:"stale"};
        const result=await run(terms,{deadline:input.deadline,reserveMs:1000,signal:input.signal,...(job?{job}:{})},
          async(tx,action)=>{state.completion=await finish(tx,action);return state.completion;},hint);
        return result==="busy"?"busy":state.completion;
      };
    }
  };
}
