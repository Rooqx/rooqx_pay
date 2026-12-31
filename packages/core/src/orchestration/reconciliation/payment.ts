import {attemptPartition,type CheckoutRecoveryOwner} from "./ownership";
import { conversionTerms,readConversion,applyConversionRead,type ConversionReadTerms,type ResolveConversionReader } from "./conversion";
import { sql } from "kysely";
import { randomInt } from "node:crypto";
import { lockCheckout } from "../../domain/checkout/orders";
import { lockAttemptPayments } from "../../domain/payments/records";
import { observationSchedule } from "./policy";
import type { ObservationTarget, SettlementPolicy, VerifiedObservation } from "../../domain/settlement";
import { createCanonicalMoney, isSupportedCurrency } from "../../foundation/money";
import type { CanonicalMoney } from "../../foundation/money";
import { RooqxError } from "../../foundation/errors";
import { generateUuidV7 } from "../../infra/database/uuid";
import { correlateObservation, type ObservationExpectation, type PaymentMethod, type ProviderAdapter } from "../../infra/providers/contract";
import type { MerchantBinding } from "../../infra/vault/eligibility";
import { committed, type InboxDatabase, type InboxTx, type Completion } from "../webhooks/inbox";
import { applyPaymentRead, type ReadInbox, type Reconciliation, type InboxBatch } from "../webhooks/processor";
import { observeResource } from "./observation";
import { withFence, type RepairLease } from "./leases";

/** Local, immutable checkout terms supplied to the trusted credential/transport resolver. */
export interface PaymentReadTerms {
  target: ObservationTarget;
  binding: MerchantBinding;
  readable:boolean;
  reference: string;
  amount: CanonicalMoney;
  revisionId: string;
  mode: "payment" | "credits";
  generation: string;
  remoteCustomerId: string | null;
  remoteSessionId: string | null;
  remoteIntentId: string | null;
  remoteItemId: string | null;
  /** Optional qualified follow-up interval after the fixed 72-hour review deadline. */
  followUpMs?:number;
}
/** Resolve current verified credentials, route and adapter context for this local attempt.
 * Must bind the local customer and honor the deadline/signal; no mutation operations are exposed.
 */
export type ResolvePaymentReader = (terms: Readonly<PaymentReadTerms>, budget: {deadline:number;signal:AbortSignal}) =>
  Promise<Pick<ProviderAdapter,"scope"|"verifyPayment"> & {region:string;method:PaymentMethod;followUpMs?:number}>;

async function termsFor(tx: InboxTx, target: ObservationTarget): Promise<PaymentReadTerms | ConversionReadTerms | undefined> {
  const a = await tx.db.selectFrom("provider_transactions").selectAll()
    .where("project_id","=",target.projectId).where("environment","=",target.environment)
    .where("customer_id","=",target.customerId).where("order_id","=",target.orderId)
    .where("session_id","=",target.sessionId).where("id","=",target.attemptId).executeTakeFirst();
  if (!a) return;
  if(a.conversion_trial_claim_id!=null) return conversionTerms(tx,target);
  const account = await tx.db.selectFrom("merchant_provider_accounts").select(["provider","merchant_ref","verified_at","disabled_at"])
    .where("project_id","=",target.projectId).where("environment","=",target.environment)
    .where("id","=",a.account_id).executeTakeFirst();
  const revision = await tx.db.selectFrom("order_revisions").selectAll()
    .where("project_id","=",target.projectId).where("environment","=",target.environment)
    .where("customer_id","=",target.customerId).where("order_id","=",target.orderId).where("id","=",a.revision_id).executeTakeFirst();
  if (!account || !revision || revision.mode === "subscription" || !isSupportedCurrency(revision.currency)) return;
  const customer = await tx.db.selectFrom("customer_provider_links").select("remote_id")
    .where("project_id","=",target.projectId).where("environment","=",target.environment)
    .where("account_id","=",a.account_id).where("customer_id","=",target.customerId).executeTakeFirst();
  return {target,readable:account.verified_at!==null && account.disabled_at===null, binding:{projectId:target.projectId,environment:target.environment,accountId:a.account_id,
    provider:account.provider,merchantRef:account.merchant_ref},reference:a.reference,
    amount:createCanonicalMoney(BigInt(revision.amount_minor),revision.currency),revisionId:revision.id,mode:revision.mode,
    generation:a.generation,remoteCustomerId:customer?.remote_id??null,
    remoteSessionId:a.remote_session_id,remoteIntentId:a.remote_intent_id,remoteItemId:a.remote_item_id};
}

/** Keep unknown work due without altering its financial projection. The first send time
 * anchors checkpoints; a review event contains only opaque local identity and no provider payload.
 */
async function schedule(tx:InboxTx,terms:PaymentReadTerms|ConversionReadTerms,completion:Completion,policy:SettlementPolicy,localOnly=false,retryAfterMs=0,action?:Reconciliation) {
  const {target}=terms;
  await lockCheckout(tx,target);
  const payments=await lockAttemptPayments(tx,target,target.attemptId);
  const attempt=await tx.db.selectFrom("provider_transactions").selectAll().where("project_id","=",target.projectId)
    .where("environment","=",target.environment).where("id","=",target.attemptId).forUpdate().executeTakeFirstOrThrow();
  const terminal=attempt.state==="succeeded" || attempt.state==="unpayable";
  if(attempt.generation!==terms.generation || (terminal && completion!=="review")) return false;
  const now=await tx.readClockTimestamp();
  const first=Math.min(now.getTime(),(attempt.sent_at??attempt.created_at).getTime());
  const plan=observationSchedule(first,now.getTime(),randomInt(0,30001),terms.followUpMs,retryAfterMs);
  if(localOnly && !plan.escalate) return false;
  const error=completion==="review" || plan.escalate ? "verification_required" : "unresolved";
  const next=new Date(plan.providerAt);
  if(!localOnly && !terminal) {
    await tx.db.updateTable("provider_transactions").set({next_reconcile_at:next,last_error_code:error})
    .where("id","=",attempt.id).execute();
    for(const p of payments) if(["pending","processing","uncertain","quarantined"].includes(p.status)) {
      await tx.db.updateTable("payments").set({next_reconcile_at:next,last_error_code:error}).where("id","=",p.id).execute();
    }
  }
  if(error==="verification_required") {
    // A qualified partial capture already owns an assigned, charge-specific
    // review. Do not create a second generic "unknown money" case for it.
    // An independent malformed/contradictory read remains reviewable.
    if(terms.mode==="conversion"&&(localOnly||action?.kind==="conversion")) {
      let captured=tx.db.selectFrom("payment_events as e").innerJoin("payments as p","p.id","e.payment_id")
        .innerJoin("adjustment_cases as c","c.id","e.case_id")
        .select("e.id").where("e.project_id","=",target.projectId).where("e.environment","=",target.environment)
        .where("e.customer_id","=",target.customerId).where("e.account_id","=",attempt.account_id).where("p.attempt_id","=",attempt.id)
        .where("e.kind","=","conversion_capture_coverage").where("c.resolution","is",null).where("c.state","in",["open","review"]);
      if(action?.kind==="conversion") {
        const proof=JSON.stringify(action.graph), prior=sql`e.facts->'conversion'->'graph'`, observed=sql`${proof}::jsonb`;
        captured=captured.where(sql<boolean>`(${prior})-'kind'-'invoice'=(${observed})-'kind'-'invoice'
          AND (${prior}->'invoice')-'periodStart'-'periodEnd'=(${observed}->'invoice')-'periodStart'-'periodEnd'`);
      }
      const captureCase=await captured.executeTakeFirst();
      if(captureCase) return false;
    }
    // Unsupported, mismatched or aged reads need an assigned case without asserting
    // captured money. A provisional payment already exists for a claimed checkout.
    const provisional=payments.find(p=>p.capture_id===null && p.account_id===attempt.account_id) ??
      payments.find(p=>p.account_id===attempt.account_id);
    if(provisional) {
      const created=await tx.db.insertInto("adjustment_cases").values({id:generateUuidV7(),project_id:target.projectId,environment:target.environment,
        customer_id:target.customerId,account_id:attempt.account_id,payment_id:provisional.id,kind:"payment_read_review",
        case_ref:"payment-read:"+attempt.id,state:"open",assigned_to:policy.assignee,deadline:new Date(first+72*3600000),
        next_reconcile_at:new Date(now.getTime()+24*3600000),last_error_code:error})
        .onConflict(c=>c.columns(["project_id","environment","account_id","kind","case_ref"]).doNothing()).returning("id").executeTakeFirst();
      // The payment review hook below already notifies the assignee at the deadline.
      // Do not enqueue a duplicate overdue case in the same sweep and starve other aged rows.
      if(created && plan.escalate) await tx.db.insertInto("audit_logs").values({id:generateUuidV7(),project_id:target.projectId,
        environment:target.environment,action:"case.review.overdue",actor_ref:policy.assignee,resource_ref:created.id,
        command_ref:null,correlation_id:generateUuidV7(),reason_code:error,outcome:"recorded"}).execute();
    }
    const prior=await tx.db.selectFrom("audit_logs").select("id").where("project_id","=",target.projectId)
      .where("environment","=",target.environment).where("resource_ref","=",attempt.id).where("action","=","payment.read.review").executeTakeFirst();
    if(prior) return false;
    const eventKey="payment-read-review:"+attempt.id;
    const event=await tx.db.insertInto("hook_deliveries").values({id:generateUuidV7(),project_id:target.projectId,
      environment:target.environment,event_key:eventKey,destination:policy.destination,delivery_key:generateUuidV7(),
      receipt_id:null,state:"pending",next_reconcile_at:now,envelope:JSON.stringify({version:1,kind:"onPaymentQuarantined",
        projectId:target.projectId,environment:target.environment,attemptId:attempt.id,reason:error,deadline:new Date(first+72*3600000).toISOString()})})
      .onConflict(c=>c.columns(["project_id","environment","event_key","destination"]).doNothing()).returning("id").executeTakeFirst();
    if(event) await tx.db.insertInto("audit_logs").values({id:generateUuidV7(),project_id:target.projectId,environment:target.environment,
      action:"payment.read.review",actor_ref:policy.assignee,resource_ref:attempt.id,command_ref:null,correlation_id:event.id,
      reason_code:error,outcome:"recorded"}).execute();
    return !!event;
  }
  return false;
}

type Hint = Parameters<ReadInbox>[0]["envelope"]["hints"][number];

/** Compose the read-only adapter boundary with the existing financial coordinator.
 * Only server-authorized targets may enter observe(); notification IDs are lookup hints, never terms.
 */
export function createPaymentCoordinator(db: InboxDatabase, routing: SettlementPolicy, resolve: ResolvePaymentReader,resolveConversion?:ResolveConversionReader,checkoutOwner?:CheckoutRecoveryOwner) {
  const policy = {...routing};
  async function read(terms: PaymentReadTerms|ConversionReadTerms, budget: {deadline:number;signal:AbortSignal}, hint?: Hint): Promise<Reconciliation> {
    if (budget.signal.aborted || Date.now() >= budget.deadline) return {kind:"retry"};
    if(terms.mode==="conversion") return readConversion(db,terms,policy,budget,resolveConversion,hint);
    // Keep the known local binding even when credentials are no longer eligible.
    // Assign review for this item instead of aborting every other account's sweep.
    if(!terms.readable) return {kind:"review"};
    const adapter = await resolve(structuredClone(terms),budget);
    if(adapter.followUpMs!==undefined) {
      if(!Number.isSafeInteger(adapter.followUpMs) || adapter.followUpMs<=0 || adapter.followUpMs>365*86400000) return {kind:"review"};
      terms.followUpMs=adapter.followUpMs;
    }
    const {binding,reference,amount,target} = terms;
    const scope = {...adapter.scope};
    if (scope.provider !== binding.provider || scope.merchantRef !== binding.merchantRef || scope.environment !== binding.environment ||
        (hint && hint.apiVersion !== scope.apiVersion)) return {kind:"review"};
    const resourceId = binding.provider === "stripe" ? terms.remoteSessionId ?? hint?.ids.session ?? terms.remoteIntentId ?? hint?.ids.intent : undefined;
    // Stripe has no reference-only verification endpoint. Retain the unresolved attempt for a later signed hint.
    if (binding.provider === "stripe" && !resourceId) return {kind:"review"};
    if (budget.signal.aborted || Date.now() >= budget.deadline) return {kind:"retry"};
    const result = await adapter.verifyPayment({...scope,reference,amount,operation:"verifyPayment",operationId:target.attemptId,region:adapter.region,method:adapter.method,
      ...(resourceId ? {resourceId} : {})});
    if (result.observations.length !== 1 || result.reviewRequired) return {kind:"review"};
    const proof = result.observations[0]!;
    const expected: ObservationExpectation = {...scope,reference,amount,resource:"payment",ids:{
      ...(terms.remoteCustomerId ? {customer:terms.remoteCustomerId} : {}),
      ...(terms.remoteSessionId ? {session:terms.remoteSessionId} : {}),
      ...(terms.remoteIntentId ? {intent:terms.remoteIntentId} : {}),
      ...(terms.remoteItemId ? {item:terms.remoteItemId} : {})}};
    const verified = correlateObservation(proof,expected);
    if (proof.source !== "api_read" || verified.outcome === "mismatch" || verified.outcome === "unknown") return {kind:"review"};
    if (verified.outcome !== "verified_success" && verified.outcome !== "rejected") return {kind:"retry"};
    const captureId = verified.ids.charge ?? verified.ids.payment ?? verified.ids.transaction;
    if (!verified.amount || (verified.outcome === "verified_success" && !captureId)) return {kind:"review"};
    const base = {binding,customerId:target.customerId,remoteCustomerId:verified.ids.customer??null,reference,
      ...(verified.ids.session?{remoteSessionId:verified.ids.session}:{}),
      ...(verified.ids.intent?{remoteIntentId:verified.ids.intent}:{}),...(verified.ids.item?{remoteItemId:verified.ids.item}:{}),
      revisionId:terms.revisionId,mode:terms.mode,amountMinor:amount.amountMinor,currency:amount.currency,
      factKey:generateUuidV7(),source:"lookup" as const,correlationId:generateUuidV7(),generation:terms.generation};
    const fact: VerifiedObservation = verified.outcome === "verified_success" ?
      {...base,kind:"capture",captureId:captureId!,capturedAt:new Date(verified.effectiveAt)} : {...base,kind:"failure"};
    return {kind:"payment",target,proof,expected,fact,policy};
  }
  // All known hints resolve under original account, never customer/plan metadata.
  async function selectHint(input:Parameters<ReadInbox>[0]) {
    const hint=input.envelope.hints[0];
    if(!hint||!["payment","subscription"].includes(hint.resource)) return {kind:"none" as const};
    return committed(db,async tx=>{
      const rows=await tx.db.selectFrom("provider_transactions").selectAll()
        .where("project_id","=",input.scope.projectId).where("environment","=",input.scope.environment)
        .where("account_id","=",input.accountId).where(attemptPartition("provider_transactions",checkoutOwner)).where(eb=>eb.or([
          eb("reference","=",hint.reference),
          ...(hint.ids.session?[eb("remote_session_id","=",hint.ids.session)]:[]),
          ...(hint.ids.intent?[eb("remote_intent_id","=",hint.ids.intent)]:[]),
          ...(hint.ids.subscription?[sql<boolean>`to_jsonb(provider_transactions)->>'conversion_remote_subscription_id' = ${hint.ids.subscription}`]:[]),
          ...(hint.ids.invoice?[sql<boolean>`to_jsonb(provider_transactions)->>'conversion_first_invoice_id' = ${hint.ids.invoice}`]:[])
        ])).limit(2).execute();
      if(rows.length>1) return rows.some(r=>r.conversion_trial_claim_id!=null)?{kind:"ambiguous" as const}:{kind:"none" as const};
      const a=rows[0];
      if(!a||!a.session_id) return {kind:"none" as const};
      if(hint.resource==="subscription"&&a.conversion_trial_claim_id==null) return {kind:"none" as const};
      if(a.conversion_trial_claim_id!=null&&hint.resource==="subscription"&&hint.ids.invoice&&
        a.conversion_first_invoice_id&&hint.ids.invoice!==a.conversion_first_invoice_id&&
        hint.ids.subscription===a.conversion_remote_subscription_id) {
        // Only a proven winning bound subscription may enter genuine renewal lookup.
        const winner=await tx.db.selectFrom("subscriptions").select("id").where("project_id","=",a.project_id)
          .where("environment","=",a.environment).where("customer_id","=",a.customer_id).where("account_id","=",a.account_id)
          .where("remote_id","=",hint.ids.subscription).executeTakeFirst();
        if(winner) return {kind:"none" as const};
        return {kind:"ambiguous" as const};
      }
      const terms=await termsFor(tx,{projectId:input.scope.projectId,environment:input.scope.environment,attemptId:a.id,customerId:a.customer_id,orderId:a.order_id,sessionId:a.session_id});
      return terms?{kind:"found" as const,terms}:{kind:"none" as const};
    });
  }
  async function inboxTerms(input:Parameters<ReadInbox>[0]) {
    const selected=await selectHint(input);
    return selected.kind==="found"?selected.terms:undefined;
  }
  async function conversionHint(input:Parameters<ReadInbox>[0]) {
    const selected=await selectHint(input);
    return selected.kind==="ambiguous"||(selected.kind==="found"&&selected.terms.mode==="conversion");
  }
  const readInbox: ReadInbox = async input => {
    const terms = await inboxTerms(input);
    return terms ? read(terms,input,input.envelope.hints[0]) : {kind:"retry"};
  };
  /** For payment inbox work, the same resource and account admission spans the read and inbox commit. */
  function coordinate(job?: RepairLease): NonNullable<InboxBatch["coordinate"]> {
    return async (input,finish) => {
      const selected=await selectHint(input);
      const terms=selected.kind==="found"?selected.terms:undefined;
      if (!terms) {
        // Preserve unresolved orphans on the normal retry/review schedule, even without an attempt.
        const work=(tx:InboxTx)=>finish(tx,{kind:selected.kind==="ambiguous"?"review":input.envelope.hints[0]?.resource==="payment"?"retry":"review"});
        return job ? withFence(db,[job],work) : committed(db,work);
      }
      let completion: Completion|"stale" = "stale";
      const result = await observeResource<Reconciliation>(db,input.scope,
        {accountId:terms.binding.accountId,kind:"payment",originalId:terms.target.attemptId},
        {deadline:input.deadline,reserveMs:1000,signal:input.signal,...(job?{job}:{})},
        async budget=>({kind:"verified", value:await read(terms,budget,input.envelope.hints[0])}),
        async(tx,result)=>{
          if(result.kind==="verified") completion=await finish(tx,result.value);
          else completion=await finish(tx,{kind:"retry"});
          if(completion==="retry" || completion==="review") await schedule(tx,terms,completion,policy,false,result.kind==="rate_limited"?result.retryAfterMs:0,result.kind==="verified"?result.value:undefined);
        });
      return result==="busy"?"busy":completion;
    };
  }
  return {readInbox,coordinate,conversionHint,
    /** Pull and cron use the same attempt lease, trusted read, and application transaction. */
    async observe(input: ObservationTarget, options:{deadline:number;reserveMs:number;signal?:AbortSignal;job?:RepairLease;reviewOnly?:boolean;statusOnly?:boolean}) {
      const target = {...input};
      const terms = await committed(db,async tx=>{
        const owned=await tx.db.selectFrom("provider_transactions").select("id").where("project_id","=",target.projectId).where("environment","=",target.environment)
          .where("id","=",target.attemptId).where(attemptPartition("provider_transactions",checkoutOwner)).executeTakeFirst();
        return owned?termsFor(tx,target):undefined;
      });
      if (!terms) throw new RooqxError("VALIDATION_ERROR");
      // The durable local deadline is independent of provider admission and never moves provider eligibility.
      const reviewWork=async(tx:InboxTx)=>{
        if(options.signal?.aborted || Date.now()>=options.deadline) throw new RooqxError("OUTCOME_UNKNOWN");
        const result=await schedule(tx,terms,"retry",policy,true);
        if(options.signal?.aborted || Date.now()>=options.deadline) throw new RooqxError("OUTCOME_UNKNOWN");
        return result;
      };
      if(options.signal?.aborted || Date.now()>=options.deadline-options.reserveMs) return "busy";
      const reviewed=await (options.job?withFence(db,[options.job],reviewWork):committed(db,reviewWork));
      if(options.reviewOnly) return reviewed?"review":"busy";
      const state:{completion:Completion|"rate_limited"}={completion:"retry"};
      let eligibleForStatus=true;
      const result = await observeResource<Reconciliation>(db,target,{accountId:terms.binding.accountId,kind:"payment",originalId:target.attemptId},options,
        async budget=>{
          if(options.statusOnly) {
            // Polling does not initiate reads for terminal presentations. Cron can still
            // discover late captures after expiry or cancellation.
            const eligible=await committed(db,async tx=>{
              const session=await tx.db.selectFrom("checkout_sessions").select(["id","expires_at"])
                .where("project_id","=",target.projectId).where("environment","=",target.environment)
                .where("id","=",target.sessionId).where("customer_id","=",target.customerId)
                .where("order_id","=",target.orderId).where("state","=","open").executeTakeFirst();
              const attempt=await tx.db.selectFrom("provider_transactions").select("state")
                .where("project_id","=",target.projectId).where("environment","=",target.environment)
                .where("id","=",target.attemptId).executeTakeFirst();
              return !!session && session.expires_at>await tx.readClockTimestamp() && !!attempt && ["sending","usable","uncertain","review","superseded"].includes(attempt.state);
            });
            if(!eligible) {eligibleForStatus=false;return {kind:"verified",value:{kind:"retry"}};}
          }
          return {kind:"verified",value:await read(terms,budget)};
        },
        async (tx,result)=>{
          if(!eligibleForStatus) return;
          if (result.kind !== "verified") {
            if(result.kind==="rate_limited") state.completion="rate_limited";
            if(result.kind==="review") state.completion="review";
            await schedule(tx,terms,result.kind==="review"?"review":"retry",policy,false,result.kind==="rate_limited"?result.retryAfterMs:0);return;
          }
          const action = result.value;
          if (action.kind === "payment") state.completion = await applyPaymentRead(tx,{project_id:target.projectId,environment:target.environment,
            account_id:terms.binding.accountId,id:generateUuidV7()},action);
          else if(action.kind==="conversion") state.completion=await applyConversionRead(tx,{project_id:target.projectId,environment:target.environment,account_id:terms.binding.accountId},action);
          else state.completion=action.kind==="review"?"review":"retry";
          if(state.completion==="review" || state.completion==="retry") await schedule(tx,terms,state.completion,policy,false,0,action);
        });
      return result==="busy"?(reviewed?"review":"busy"):state.completion==="processed"?"applied":state.completion;
    }};
}
