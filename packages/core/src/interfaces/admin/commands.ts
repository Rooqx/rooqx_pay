import { z } from "zod";
import { sql } from "kysely";
import type { DatabaseClient } from "../../infra/database/client";
import type { DatabaseSchema } from "../../infra/database/schema";
import { RooqxError } from "../../foundation/errors";
import { claimCommand,completeLocalCommand,completeRecoveredCommand,preparePossibleSend,releaseCommand,type CommandLease } from "../../orchestration/idempotency/commands";
import { reserveRefund } from "../../domain/refunds";
import { grant,spend } from "../../domain/credits/ledger";
import { cancelSubscription,extendTrial } from "../../domain/subscriptions";
import { replayHook } from "../../orchestration/hooks";
import { createCaseService } from "../../domain/payments/cases";
import type { AdminAction } from "../../types";
import { inputs,type Principal } from "./policy";
import { adminAudit,columns,type AdminScope,type AdminTx } from "./sessions";
import { customer,missing } from "./reads";

export class AdminDenied extends RooqxError<"VALIDATION_ERROR"> {constructor(){super("VALIDATION_ERROR");}}
export class AdminUnavailable extends RooqxError<"UNSUPPORTED_CAPABILITY"> {constructor(){super("UNSUPPORTED_CAPABILITY");}}
type Base={commandId:string;reason:string};
type Refund=z.infer<typeof inputs.refund>|z.infer<typeof inputs.exceptionalRefund>;
type Adjust=z.infer<typeof inputs.adjustCredits>;
type Cancel=z.infer<typeof inputs.cancelSubscription>;
type Extend=z.infer<typeof inputs.extendTrial>;
type Hook=z.infer<typeof inputs.replayHook>;
type Case=z.infer<typeof inputs.resolveCase>;
export type BridgeAction="cancelSubscription"|"extendTrial"|"replayHook"|"resolveCase";
export type BridgeInput=Cancel|Extend|Hook|Case;
type Blocked={blocked:string};
export const blocked=(code:string):Blocked=>({blocked:code});
const commandScope=(s:AdminScope,action:AdminAction)=>({...s,ownerScope:"administration",operationKind:"admin."+action});
async function claim(t:AdminTx,s:AdminScope,p:Principal,action:AdminAction,v:Base,replay:(id:string)=>Promise<boolean>){
  const scope=commandScope(s,action);
  return claimCommand(t,{...scope,keys:{explicit:v.commandId},intent:{terms:v}},{
    authorize:async()=>({scope,actorRef:p.actor!}),validateReplay:async(_t,_s,r)=>await replay(r.resourceId)?"available":"missing"
  });
}
async function audit(t:AdminTx,s:AdminScope,p:Principal,action:AdminAction,v:Base,resource:string|null,outcome:string,correlation:string){
  await adminAudit(t,s,"admin."+action,p.actor!,resource,v.commandId,v.reason,outcome,correlation);
}
async function payment(t:AdminTx,s:AdminScope,v:{customerId:string;paymentId:string}){
  const row=await t.db.selectFrom("payments").select(["id","currency"]).where(eb=>eb.and({...columns(s),customer_id:v.customerId})).where("id","=",v.paymentId).executeTakeFirst();
  if(!row)throw new AdminDenied();
  return row;
}
async function refundRow(t:AdminTx,s:AdminScope,v:Refund,id:string){
  const row=await t.db.selectFrom("refunds").select(["id","payment_id","amount_minor","currency","status"])
    .where(eb=>eb.and({...columns(s),customer_id:v.customerId,payment_id:v.paymentId})).where("id","=",id).executeTakeFirst();
  return row?{id:row.id,paymentId:row.payment_id,amountMinor:row.amount_minor,currency:row.currency,status:row.status}:null;
}
/** Reserve only through the existing refund owner. Pending is not a paid refund. */
export async function refund(t:AdminTx,s:AdminScope,p:Principal,action:"refund"|"exceptionalRefund",v:Refund){
  const pay=await payment(t,s,v);
  if(p.role==="operator"){
    const limits=p.limits?.refundMinor as Record<string,string>|undefined;
    const max=limits&&Object.hasOwn(limits,pay.currency)?limits[pay.currency]:undefined;
    if(!max||BigInt(v.amountMinor)>BigInt(max)){await audit(t,s,p,action,v,null,"denied",v.commandId);return blocked("ADMIN_DENIED");}
  }
  const c=await claim(t,s,p,action,v,async id=>!!await refundRow(t,s,v,id));
  if(c.kind==="blocked"){await audit(t,s,p,action,v,null,c.error.code,v.commandId);return blocked(c.error.code);}
  if(c.kind==="recover")return blocked("OUTCOME_UNKNOWN");
  if(c.kind==="replay"){
    await audit(t,s,p,action,v,c.result.resourceId,"replayed",c.commandId);
    return (await refundRow(t,s,v,c.result.resourceId))??missing();
  }
  const r=await completeLocalCommand(t,c.lease,async(_t,id)=>{
    const row=await reserveRefund(t,{...s,customerId:v.customerId,paymentId:v.paymentId,businessKey:"admin:"+id,
      currency:pay.currency,amountMinor:BigInt(v.amountMinor),reason:v.reason,actorRef:p.actor!,destination:"sdk",
      ...("reverseUnits" in v&&v.reverseUnits!==undefined?{reverseUnits:v.reverseUnits}:{})});
    await audit(t,s,p,action,v,row.id,"reserved",id);
    return row.id;
  });
  return (await refundRow(t,s,v,r.resourceId))??missing();
}
/** Atomic owner adjustment with a durable unique group; purchased lots and
 * held/expired units still obey the shared ledger's eligibility rules. */
export async function adjust(t:AdminTx,s:AdminScope,p:Principal,v:Adjust){
  const owner=await customer(t,s,v.customerId);
  const c=await claim(t,s,p,"adjustCredits",v,async id=>!!await t.db.selectFrom("credit_ledger_entries").select("id")
    .where(eb=>eb.and({...columns(s),customer_id:v.customerId})).where("group_id","=",id).executeTakeFirst());
  if(c.kind==="blocked"){await audit(t,s,p,"adjustCredits",v,null,c.error.code,v.commandId);return blocked(c.error.code);}
  if(c.kind==="recover")return blocked("OUTCOME_UNKNOWN");
  if(c.kind==="replay"){
    await audit(t,s,p,"adjustCredits",v,c.result.resourceId,"replayed",c.commandId);
    return {groupId:c.result.resourceId,status:"completed"};
  }
  const r=await completeLocalCommand(t,c.lease,async(_t,id)=>{
    const cmd={...owner,groupId:id,reason:v.reason};
    if(v.direction==="up")await grant(t,cmd,BigInt(v.units),v.expiresAt?new Date(v.expiresAt):null,"adjust_up");
    else if((await spend(t,cmd,BigInt(v.units),"adjust_down")).status!=="applied")return missing();
    await audit(t,s,p,"adjustCredits",v,id,"completed",id);
    return id;
  });
  return {groupId:r.resourceId,status:"completed"};
}
async function target(t:AdminTx,s:AdminScope,p:Principal,action:BridgeAction,v:BridgeInput){
  if(action==="replayHook"){
    const h=v as Hook;
    const row=await t.db.selectFrom("hook_deliveries").select(["delivery_key","state"]).where(eb=>eb.and(columns(s))).where("delivery_key","=",h.deliveryKey).executeTakeFirst();
    if(!row)throw new AdminDenied();
    return {id:row.delivery_key,row};
  }
  if(action==="resolveCase"){
    const c=v as Case;await payment(t,s,c);
    const row=await t.db.selectFrom("adjustment_cases").select(["id","kind","state"]).where(eb=>eb.and({...columns(s),customer_id:c.customerId,payment_id:c.paymentId}))
      .where("id","=",c.caseId).executeTakeFirst();
    if(!row)throw new AdminDenied();
    if(!["surplus_payment","observation_mismatch","merchant_scope_mismatch","remote_identity_conflict","target_ownership_mismatch"].includes(row.kind))throw new AdminUnavailable();
    const destinations=await t.db.selectFrom("payment_events as e").innerJoin("hook_deliveries as h",j=>j
      .onRef("e.project_id","=","h.project_id").onRef("e.environment","=","h.environment")
      .on("h.event_key","=",sql<string>`'case-transition:' || e.correlation_id::text`))
      .select("h.destination").distinct().where("e.project_id","=",s.projectId).where("e.environment","=",s.environment)
      .where("e.customer_id","=",c.customerId).where("e.payment_id","=",c.paymentId).where("e.case_id","=",c.caseId).limit(2).execute();
    // Never invent a lifecycle destination; the installed case's original
    // protected transition must establish one unambiguous existing route.
    if(destinations.length!==1)throw new AdminUnavailable();
    return {id:row.id,row,destination:destinations[0]!.destination};
  }
  const q=v as Cancel|Extend;
  const row=await t.db.selectFrom("subscriptions").select(["id","remote_id","account_id","trial_end","cancel_at","state","trial_terms"])
    .where(eb=>eb.and({...columns(s),customer_id:q.customerId})).where("id","=",q.subscriptionId).executeTakeFirst();
  if(!row)throw new AdminDenied();
  if(action==="extendTrial"&&p.role==="operator"&&(!p.limits?.trialEndBefore||new Date((q as Extend).end).getTime()>p.limits.trialEndBefore))throw new AdminDenied();
  return {id:row.id,row};
}
/** These domain owners expose their own transaction boundaries. Persist a
 * fenced admission before invoking one; never pretend a rolled-back or
 * unknown second transaction completed. Recovery is observation-only. */
export async function admitBridge(t:AdminTx,s:AdminScope,p:Principal,action:BridgeAction,v:BridgeInput){
  const a=await target(t,s,p,action,v);
  const c=await claim(t,s,p,action,v,async id=>id===a.id);
  if(c.kind==="blocked"){await audit(t,s,p,action,v,a.id,c.error.code,v.commandId);return blocked(c.error.code);}
  if(c.kind==="replay"){
    await audit(t,s,p,action,v,a.id,"replayed",c.commandId);
    return {kind:"result" as const,value:{id:a.id,status:c.result.outcome==="applied"?"completed":"not_applied"}};
  }
  if(c.kind==="recover")return {kind:"observe" as const,lease:c.lease,id:a.id};
  // Preflight only local, protected operations. The domain rechecks state in
  // its own transaction and receives no provider services or bank data.
  if(action==="replayHook"&&a.row.state!=="dead_letter")throw new AdminDenied();
  if((action==="cancelSubscription"||action==="extendTrial")&&"remote_id" in a.row&&a.row.remote_id!==null)throw new AdminUnavailable();
  await preparePossibleSend(t,c.lease,async()=>a.id);
  await audit(t,s,p,action,v,a.id,"admitted",c.lease.commandId);
  return {kind:"execute" as const,lease:c.lease,id:a.id,destination:"destination" in a?a.destination:undefined};
}
export async function performBridge(db:DatabaseClient<DatabaseSchema>,s:AdminScope,actor:string,action:BridgeAction,v:BridgeInput,lease:CommandLease,destination:string|undefined){
  const key="admin:"+lease.commandId;
  if(action==="replayHook"){
    const h=v as Hook;
    return await replayHook(db,{...s,deliveryKey:h.deliveryKey,actorRef:actor,correlationId:lease.commandId})?"completed":"not_applied";
  }
  if(action==="resolveCase"){
    const c=v as Case,scope={...s,customerId:c.customerId,paymentId:c.paymentId};
    if(!destination)throw new AdminUnavailable();
    // Only the existing local reviewed disposition service can resolve these
    // cases. Provider disputes and financial corrections remain closed.
    const result=await createCaseService(db,async(operation,actual)=>operation==="resolve"&&actual.projectId===scope.projectId&&actual.environment===scope.environment&&actual.customerId===scope.customerId&&actual.paymentId===scope.paymentId)
      .resolve(scope,c.caseId,{revision:c.revision,disposition:c.disposition,reason:c.reason,evidenceRef:c.evidenceRef,actorRef:actor,destination});
    return result.resolution===c.disposition&&result.state==="resolved"?"completed":"review";
  }
  const q=v as Cancel|Extend,owner={...s,customerId:q.customerId};
  if(action==="cancelSubscription")return cancelSubscription(db,{owner,subscriptionId:q.subscriptionId,commandKey:key,actor,reason:q.reason,
    correlationId:lease.commandId,mode:"period_end"});
  return extendTrial(db,{owner,subscriptionId:q.subscriptionId,commandKey:key,actor,reason:q.reason,correlationId:lease.commandId,end:new Date((q as Extend).end)});
}
async function observed(t:AdminTx,s:AdminScope,action:BridgeAction,v:BridgeInput,lease:CommandLease,id:string){
  if(action==="replayHook"){
    const row=await t.db.selectFrom("audit_logs").select("id").where(eb=>eb.and(columns(s)))
      .where("action","=","hook.replay").where("resource_ref","=",id).where("correlation_id","=",lease.commandId).executeTakeFirst();
    return row?"completed":"unknown";
  }
  if(action==="resolveCase"){
    const c=v as Case;
    // The owner records its exact reviewed revision, reason and evidence
    // reference. Do not infer a completion from an unrelated case state.
    const event=await t.db.selectFrom("payment_events").select("facts")
      .where(eb=>eb.and({...columns(s),customer_id:c.customerId,payment_id:c.paymentId})).where("case_id","=",id)
      .where("kind","=","case_resolution").where("fact_key","=",JSON.stringify(["case-resolution",id,c.revision])).executeTakeFirst();
    const f=event?.facts;
    const admission=await t.db.selectFrom("audit_logs").select("actor_ref").where(eb=>eb.and(columns(s)))
      .where("action","=","admin.resolveCase").where("resource_ref","=",id).where("command_ref","=",c.commandId)
      .where("correlation_id","=",lease.commandId).where("outcome","=","admitted").limit(2).execute();
    // A different reviewed command on this same case revision is not proof
    // that this admitted actor performed the disposition. Never claim it.
    if(admission.length===1&&f&&typeof f==="object"&&!Array.isArray(f)&&f.revision===c.revision&&f.disposition===c.disposition&&
      f.evidenceRef===c.evidenceRef&&f.reason===c.reason&&f.actorRef===admission[0]!.actor_ref&&
      f.resultState==="resolved"&&f.resultResolution===c.disposition&&f.stale===false)
      return "completed";
    return "unknown";
  }
  const q=v as Cancel|Extend;
  const row=await t.db.selectFrom("idempotency_keys").select(["state","resource_id"]).where(eb=>eb.and(columns(s)))
    .where("owner_scope","=",q.customerId).where("operation_kind","=",action==="cancelSubscription"?"subscription.cancel":"trial.extend")
    .where("business_key","=","admin:"+lease.commandId).executeTakeFirst();
  if(row?.resource_id!==id)return "unknown";
  return row.state==="completed"?"completed":row.state==="review"?"review":"unknown";
}
export async function finishBridge(t:AdminTx,s:AdminScope,p:Principal,action:BridgeAction,v:BridgeInput,lease:CommandLease,id:string,outcome?:string){
  await target(t,s,p,action,v);
  const result=outcome??await observed(t,s,action,v,lease,id);
  if(result==="completed"||result==="not_applied"){
    await completeRecoveredCommand(t,lease,async()=>result==="completed"?"applied":"not_applied");
    await audit(t,s,p,action,v,id,result,lease.commandId);
    return {id,status:result};
  }
  await audit(t,s,p,action,v,id,result==="review"?"review":"unknown",lease.commandId);
  await releaseCommand(t,lease);
  return blocked("OUTCOME_UNKNOWN");
}
/** Record denied capability without pretending a provider operation occurred. */
export async function unavailable(t:AdminTx,s:AdminScope,p:Principal,action:AdminAction,v:Base){
  const x=v as Base&{customerId?:string;paymentId?:string;refundId?:string;accountId?:string};
  if(x.customerId&&!await t.db.selectFrom("customers").select("id").where(eb=>eb.and(columns(s))).where("id","=",x.customerId).executeTakeFirst())throw new AdminDenied();
  if(x.customerId&&x.paymentId)await payment(t,s,{customerId:x.customerId,paymentId:x.paymentId});
  if(x.refundId&&x.customerId&&x.paymentId&&!await t.db.selectFrom("refunds").select("id")
    .where(eb=>eb.and({...columns(s),customer_id:x.customerId!,payment_id:x.paymentId!})).where("id","=",x.refundId).executeTakeFirst())throw new AdminDenied();
  if(x.accountId&&!await t.db.selectFrom("merchant_provider_accounts").select("id").where(eb=>eb.and(columns(s))).where("id","=",x.accountId).executeTakeFirst())throw new AdminDenied();
  await adminAudit(t,s,"admin."+action,p.actor!,null,v.commandId,v.reason,"unavailable");
  return blocked("UNSUPPORTED_CAPABILITY");
}
