import {checkoutOwner,hookPartition,inboxPartition} from "../../../orchestration/reconciliation/ownership";
import type { ResolveConversionReader } from "../../../orchestration/reconciliation/conversion";
import { createSubscriptionProcessor, type QualifiedSubscriptionReader } from "../../../orchestration/reconciliation/subscriptions";
import { installedPrivacy, type InstalledPrivacyDependencies } from "../../../orchestration/privacy/installed";
import { coverAccount, type CaseHistoryReader } from "../../../orchestration/reconciliation/coverage";
import { createQualifiedCaseHistory, type QualifiedCaseHistoryReader } from "../../../orchestration/reconciliation/case-history";
import type { BacklogStore } from "../../../orchestration/reconciliation/health";
import { createStatusReader } from "../../../orchestration/reconciliation/status";
import { createRecoveryService, recoveryHealth } from "../../../orchestration/reconciliation/service";
import { createRecoveryHandlers } from "../recovery";
import { followUpLocalCase } from "../../../orchestration/reconciliation/cases";
import { sql } from "kysely";
import type { ObservationTarget, SettlementPolicy } from "../../../domain/settlement";
import { RooqxError } from "../../../foundation/errors";
import type { InboxDatabase, InboxTx } from "../../../orchestration/webhooks/inbox";
import { committed, persistDelivery } from "../../../orchestration/webhooks/inbox";
import { processInbox, type ReadInbox } from "../../../orchestration/webhooks/processor";
import { createHookRuntime } from "../../../orchestration/hooks/runtime";
import type { HookHandler } from "../../../orchestration/hooks";
import { createPaymentCoordinator, type ResolvePaymentReader } from "../../../orchestration/reconciliation/payment";
import { createRefundCoordinator, type ResolveRefundReader } from "../../../orchestration/reconciliation/refund";
import { dueBacklog, dueCandidates, readyDueCursor, type ReadyDueCursor } from "../../../orchestration/reconciliation/due";
import { runRepair, type RepairProcessor } from "../../../orchestration/reconciliation/runner";
import { withFence, type RepairScope } from "../../../orchestration/reconciliation/leases";
import { webhookHandler, type WebhookEndpoint } from "./index";

async function backlog(tx:InboxTx, scope:RepairScope, table:"webhook_events"|"hook_deliveries") {
  const row=(await sql<{remaining:string;oldest:Date|null}>`SELECT count(*)::text as remaining,min(CASE WHEN state='claimed' THEN coalesce(lease_until,created_at)
      ELSE coalesce(next_reconcile_at,created_at) END) as oldest
    FROM ${sql.table(table)} WHERE project_id=${scope.projectId} AND environment=${scope.environment} AND
    ${table==="webhook_events"?inboxPartition(table,scope.checkoutOwner):hookPartition(table,scope,scope.checkoutOwner)} AND
    ((state IN ('pending','failed') AND (next_reconcile_at IS NULL OR next_reconcile_at<=clock_timestamp())) OR
      (state='claimed' AND (lease_until IS NULL OR lease_until<=clock_timestamp())))`.execute(tx.db)).rows[0]!;
  return {remaining:Number(row.remaining),oldestAt:row.oldest?.getTime()??null};
}

/** Internal, scope-bound composition for the host. External authentication, scheduling and qualified transport remain the caller's responsibility; this is not a public SDK route.
 */
export function slice2Runtime(db:InboxDatabase, input:RepairScope, options:{
  policy:SettlementPolicy;resolvePayment:ResolvePaymentReader;resolveConversion?:ResolveConversionReader;resolveRefund?:ResolveRefundReader;destinations:ReadonlyMap<string,HookHandler>;
  paused:()=>boolean;redisUrl?:string;
  /** Qualified account history and optional schema-owner backlog persistence. */
  qualifiedCaseHistory?:QualifiedCaseHistoryReader;
  /** Legacy trusted transaction fixture seam; real provider sources use qualifiedCaseHistory. */
  caseHistory?:CaseHistoryReader;backlogStore?:BacklogStore;
  /** Later owners supply actual refund/case, subscription and cleanup processors, not fake empty queues. */
  otherMoney?:RepairProcessor;subscriptions?:RepairProcessor;subscriptionReader?:QualifiedSubscriptionReader;cleanup?:RepairProcessor;privacy?:InstalledPrivacyDependencies;
  /** Read-only refund/lifecycle path must acquire observation-only domain authority. */
  readNonPayment?:ReadInbox;
}) {
  const partition=checkoutOwner(input.checkoutOwner);
  const scope={projectId:input.projectId,environment:input.environment,...(partition?{checkoutOwner:partition}:{})};
  const privacy=options.privacy?installedPrivacy(db,{projectId:scope.projectId,environment:scope.environment},options.privacy):undefined;
  const cleanup=privacy?.cleanup??options.cleanup;
  if(!cleanup) throw new RooqxError("VALIDATION_ERROR");
  const ready=()=>privacy?privacy.ready():Promise.resolve(true);
  const history=options.qualifiedCaseHistory?createQualifiedCaseHistory(db,options.policy,options.qualifiedCaseHistory):options.caseHistory;
  const subscriptionProcessor=createSubscriptionProcessor(db,scope,options.policy,options.subscriptionReader);
  const shutdown=new AbortController();
  const payment=createPaymentCoordinator(db,options.policy,options.resolvePayment,options.resolveConversion,partition);
  const refund=options.resolveRefund?createRefundCoordinator(db,options.resolveRefund):undefined;
  const destinations=privacy?new Map([...options.destinations].map(([key,handler])=>[key,async (...args:Parameters<HookHandler>)=>{
    if(!await ready()) throw new RooqxError("OUTCOME_UNKNOWN");
    return handler(...args);
  }] as const)):options.destinations;
  const hooks=createHookRuntime(db,scope,destinations,options.paused,options.redisUrl,ready);
  const signalAfterCommit=async(deadline:number,signal:AbortSignal)=>{
    try {await hooks.signalDue(deadline,signal);} catch { /* Polling recovers an unavailable accelerator. */ }
  };
  // The narrow account owner cannot claim project-wide subscription/privacy
  // cleanup or case-history coverage. Those classes remain the general owner's
  // work, not an unavailable fake processor inside a broader scope.
  const outsidePartition:RepairProcessor={work:async()=>({processed:0,healed:0,skipped:0,error:null}),backlog:async()=>({remaining:0,oldestAt:null})};
  const runtime = {
    /** Raw route acknowledges only durable scoped intake, never a financial effect. */
    webhook(endpoint:Omit<WebhookEndpoint,"persist">) {
      if(endpoint.binding.projectId!==scope.projectId || endpoint.binding.environment!==scope.environment) throw new RooqxError("VALIDATION_ERROR");
      const handler=webhookHandler({...endpoint,persist:(binding,digest,envelope)=>persistDelivery(db,binding,digest,envelope)});
      return async (request:Request)=>!await ready()||shutdown.signal.aborted?new Response(null,{status:503}):handler(request);
    },
    /** Server-authorized return path; caller owns token/permission checks and public status projection. */
    async observe(target:ObservationTarget,deadline:number,signal:AbortSignal,statusOnly=false) {
      if(target.projectId!==scope.projectId || target.environment!==scope.environment) throw new RooqxError("VALIDATION_ERROR");
      if(!await ready()) throw new RooqxError("OUTCOME_UNKNOWN");
      const cancellation=AbortSignal.any([shutdown.signal,signal]);
      const result=await payment.observe(target,{deadline,reserveMs:1000,signal:cancellation,statusOnly});
      if(result==="applied" || result==="review") await signalAfterCommit(deadline,cancellation);
      return result;
    },
    /** Trusted scheduler entry: all five classes share the rotating job lease and deadline. */
    sweep: async (budget:{deadline:number;requestMs:number;reserveMs:number;signal?:AbortSignal})=>{
      if(!await ready()) throw new RooqxError("OUTCOME_UNKNOWN");
      // Cursor belongs to this sweep, not to the runtime or a competing job.
      let cursor: ReadyDueCursor|undefined;
      return runRepair(db,scope,{
      inbox:{
        async work(c){
          const r=await processInbox(db,{scope,limit:c.limit,deadline:c.deadline,signal:c.signal,
            read:payment.readInbox,coordinate:async (input,finish)=>{
              if(input.envelope.hints[0]?.resource==="payment" || (input.envelope.hints[0]?.resource==="subscription" && await payment.conversionHint(input))) return payment.coordinate(c.job)(input,finish);
              if(input.envelope.hints[0]?.resource==="refund" && refund) return refund.coordinate(c.job)(input,finish);
              if(input.envelope.hints[0]?.resource==="subscription" && options.subscriptionReader){
                return subscriptionProcessor.observeHint(c,input,finish);
              }
              const result=options.readNonPayment ? await options.readNonPayment(input) : {kind:"review" as const};
              if(input.signal.aborted || Date.now()>=input.deadline) throw new RooqxError("OUTCOME_UNKNOWN");
              return withFence(db,[c.job],tx=>finish(tx,result));
            }});
          if(r.processed || r.review) await signalAfterCommit(c.deadline,c.signal);
          const processed=r.processed+r.ignored+r.review+r.retry;
          return {processed,healed:r.processed,skipped:r.stale,deferred:r.deferred,error:r.error??(r.retry?"unavailable":null)};
        },
        backlog:()=>committed(db,tx=>backlog(tx,scope,"webhook_events"))
      },
      money:{
        async work(c){
          const candidates=await committed(db,tx=>dueCandidates(tx,scope,"money",c.limit,cursor,true));
          const item=candidates[0];
          if(!item) {
            // Work hidden by lease contention or cooldown is still due backlog, not an empty queue.
            const remaining=await committed(db,tx=>dueBacklog(tx,scope,"money"));
            return {processed:0,healed:0,skipped:0,deferred:remaining.remaining?1:0,error:remaining.remaining?"unavailable":null};
          }
          cursor=readyDueCursor([item]);
          if(item.kind==="refund" && refund) {
            const target=await committed(db,async tx=>{
              const r=await tx.db.selectFrom("refunds").select(["customer_id","payment_id"]).where("project_id","=",scope.projectId)
                .where("environment","=",scope.environment).where("id","=",item.id).executeTakeFirst();
              return r?{...scope,customerId:r.customer_id,paymentId:r.payment_id}:undefined;
            });
            if(!target) return {processed:0,healed:0,skipped:1,error:"review"};
            const result=await refund.observe(target,item.id,{deadline:c.deadline,reserveMs:1000,signal:c.signal,job:c.job,reviewOnly:!item.provider_due});
            if(result==="applied" || result==="review") await signalAfterCommit(c.deadline,c.signal);
            return {processed:result==="busy"?0:1,healed:result==="applied"?1:0,skipped:result==="busy"?1:0,
              error:result==="review"?"review":result==="retry" || result==="busy"?"unavailable":result==="rate_limited"?"rate_limited":null};
          }
          if(item.kind==="case") {
            const result=await c.commit(tx=>followUpLocalCase(tx,scope,item.id,options.policy.destination,!!history?.revisitCase && item.provider_due));
            if(result==="revisit" && history?.revisitCase) {
              const counts=await history.revisitCase(c,item.id);
              await signalAfterCommit(c.deadline,c.signal);
              return counts;
            }
            if(result==="review") {
              await signalAfterCommit(c.deadline,c.signal);
              return {processed:1,healed:0,skipped:0,error:"review"};
            }
            if(result==="stale" || result==="later") return {processed:0,healed:0,skipped:1,error:result==="later"?"unavailable":null};
          }
          if(item.kind!=="payment") return options.otherMoney?.work(c) ?? {processed:0,healed:0,skipped:1,error:"unavailable"};
          const target=await committed(db,async tx=>{
            const a=await tx.db.selectFrom("provider_transactions").select(["id","customer_id","order_id","session_id"])
              .where("project_id","=",scope.projectId).where("environment","=",scope.environment).where("id","=",item.id).executeTakeFirst();
            return a?.session_id ? {...scope,attemptId:a.id,customerId:a.customer_id,orderId:a.order_id,sessionId:a.session_id} : undefined;
          });
          if(!target) return {processed:0,healed:0,skipped:1,error:"review"};
          const result=await payment.observe(target,{deadline:c.deadline,reserveMs:1000,signal:c.signal,job:c.job,reviewOnly:!item.provider_due});
          if(result==="applied" || result==="review") await signalAfterCommit(c.deadline,c.signal);
          return {processed:result==="busy"?0:1,healed:result==="applied"?1:0,skipped:result==="busy"?1:0,
            error:result==="review"?"review":result==="retry" || result==="busy"?"unavailable":result==="rate_limited"?"rate_limited":null};
        },
        backlog:()=>committed(db,tx=>dueBacklog(tx,scope,"money"))
      },
      hooks:{
        async work(c){
          const r=await hooks.poll({limit:c.limit,deadline:c.deadline,signal:c.signal});
          const processed=r.delivered+r.failed+r.deadLetter;
          return {processed,healed:r.delivered,skipped:r.stale,deferred:r.deferred,error:r.failed?"partial_failure":null};
        },
        backlog:()=>committed(db,tx=>backlog(tx,scope,"hook_deliveries"))
      },
      subscriptions:partition?outsidePartition:options.subscriptions??subscriptionProcessor,cleanup:partition?outsidePartition:cleanup
    },{...budget,...(!partition?{coverage:(c:Parameters<typeof coverAccount>[1])=>coverAccount(db,c,options.policy.assignee,history)}:{}),
      ...(options.backlogStore?{backlogStore:options.backlogStore}:{}),signal:AbortSignal.any([shutdown.signal,...(budget.signal?[budget.signal]:[])])});
    },
    start:hooks.start,async close(){shutdown.abort();await hooks.close();}
  };
  const reconcile=createRecoveryService(runtime.sweep);
  return {...runtime,reconcile,privacy,
    /** Host supplies the independent status-rate key and actual trusted client address. */
    recoveryRoutes(config:{cronSecret?:string;vercelSecret?:string;rateKey:Buffer;pullVerifyOnStatus:boolean;clientIp(request:Request):string}) {
      const status=createStatusReader(db,scope,
        {rateKey:config.rateKey,pullVerifyOnStatus:config.pullVerifyOnStatus,observe:(target,deadline,signal)=>runtime.observe(target,deadline,signal,true)});
      return createRecoveryHandlers({...config,reconcile,async status(token,ip,signal){
        // Even a local-only status lookup must not read or admit work from an unfenced restore.
        if(!await ready()||shutdown.signal.aborted) throw new RooqxError("OUTCOME_UNKNOWN");
        const result=await status(token,ip,signal);
        if(!await ready()||shutdown.signal.aborted) throw new RooqxError("OUTCOME_UNKNOWN");
        return result;
      }});
    },
    /** Shared doctor and dashboard health, using the host's configured cadence. */
    recoveryHealth:(expectedIntervalMs:number)=>recoveryHealth(db,scope,expectedIntervalMs,options.backlogStore)
  };
}
