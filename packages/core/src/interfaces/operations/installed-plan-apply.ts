import { randomUUID,createHash } from "node:crypto";
import type { DatabaseClient } from "../../infra/database/client";
import type { DatabaseSchema } from "../../infra/database/schema";
import { runTransaction,type DatabaseTransaction } from "../../infra/database/transaction";
import type { OperationsAuthorityStore,OperatorGrant } from "../../infra/database/operations-authority";
import { record,type Payload } from "../../infra/database/operations-protocol";
import { bounded,commandQuery,preparationQuery } from "../../orchestration/plans/preparation";
import { decodePreparation,matchesReservation,type PreparedPlanRevision } from "../../orchestration/plans/preparation-material";
import { lockReservationPlan,predecessorCurrent,verifiedAccount } from "../../orchestration/plans/reservation";
import { sameReservationApproval,type PlanReservationApproval,type PlanReservationRequest } from "../../orchestration/plans/reservation-intent";
import { decodePlan,persistPlanRevision,readPlanRevision } from "../../domain/subscriptions/plans";
import { snapshotPlan } from "../../domain/subscriptions/terms";
import { prepareInstalledPlanBinding } from "./plan-binding";
import { currentPlanApproval,grantScope,installedPreparation } from "./installed-plan-resolver";

type Tx=DatabaseTransaction<DatabaseSchema>;
const digest=(raw:unknown)=>createHash("sha256").update(JSON.stringify(raw,(_k,v)=>typeof v==="bigint"?v.toString():v)).digest("hex");
export interface PlanDispatchTarget {
  readonly commandId:string;readonly preparationId:string;readonly scope:ReturnType<typeof grantScope>;
  readonly terms:PreparedPlanRevision["terms"];readonly approvalVersion:string;readonly authorityVersion:number;
  readonly restoreEpoch:number;readonly termsDigest:string;
}
/** Explicit provider-specific trusted capabilities; no bundled real provider
 * dispatch or inferred absence. The sender's response is never evidence. */
export interface QualifiedPlanApply {
  send(target:PlanDispatchTarget,signal:AbortSignal):Promise<void>;
  read(target:PlanDispatchTarget,nonce:string,signal:AbortSignal):Promise<unknown>;
}
type BoundRecord={peer:string;ref:string;planKey:string;approvalVersion:string;scopeDigest:string;termsDigest:string;restoreEpoch:number};
const pending=(commandId:string):Payload=>({status:"pending",commandId});
const review=():Payload=>({status:"review_required"});
const unknown=():Payload=>({status:"outcome_unknown"});

function approvalStill(store:OperationsAuthorityStore,grant:OperatorGrant,permission:string,request:PlanReservationRequest,approval:PlanReservationApproval):boolean{
  const fresh=currentPlanApproval(store,grant,permission,request);
  return !!fresh&&sameReservationApproval(approval,fresh);
}
async function pinned(tx:Tx,store:OperationsAuthorityStore,g:OperatorGrant,permission:string,commandId:string,
  request:PlanReservationRequest,approval:PlanReservationApproval){
  const scope=grantScope(g);
  const current=async()=>store.same(g,permission)&&approvalStill(store,g,permission,request,approval)&&
    approval.expiresAtMs>(await tx.readClockTimestamp()).getTime();
  await bounded(tx);
  if(!await current())throw Error("permission");
  const before=await verifiedAccount(tx,scope);
  if(before===undefined)throw Error("account");
  const cmd=await commandQuery(tx,scope,commandId).forUpdate().executeTakeFirst();
  if(!await current()||!cmd||cmd.state!=="pending"||cmd.outcome!==null||!matchesReservation(cmd,approval))throw Error("command");
  const row=await preparationQuery(tx,commandId).executeTakeFirst();
  const binding=await tx.db.selectFrom("plan_bindings").selectAll().where("command_id","=",commandId).executeTakeFirst();
  if(!await current()||!row||!binding||cmd.resource_id!==row.id||binding.preparation_id!==row.id||
    binding.project_id!==row.project_id||binding.environment!==row.environment||binding.account_id!==row.account_id||
    binding.installation_id!==row.installation_id||binding.provider!==row.provider||binding.plan_key!==row.plan_key||
    binding.revision!==row.revision||binding.format_version!==row.format_version||binding.hash_version!==row.hash_version||
    binding.request_hash!==row.request_hash)throw Error("binding");
  const material=decodePreparation(row,cmd,scope);
  await lockReservationPlan(tx,scope,material.terms.planKey);
  if(!await current()||await verifiedAccount(tx,scope)!==before)throw Error("scope");
  return {material,scope,current,before};
}
function readback(raw:unknown,target:PlanDispatchTarget,nonce:string,started:number):string|null{
  const r=record(raw);
  const allowed=["status","nonce","commandId","installationId","projectId","environment","accountId","provider","merchantRef","planKey",
    "revision","amountMinor","currency","interval","intervalCount","active","productRevision","providerPlanId","termsDigest","observedAtMs"];
  if(!r||Object.keys(r).length!==allowed.length||!allowed.every(k=>Object.hasOwn(r,k))||r.status!=="found"||
    r.nonce!==nonce||r.commandId!==target.commandId||r.installationId!==target.scope.installationId||
    r.projectId!==target.scope.projectId||r.environment!==target.scope.environment||r.accountId!==target.scope.accountId||
    r.provider!==target.scope.provider||r.merchantRef!==target.scope.merchantRef||r.termsDigest!==target.termsDigest||
    r.planKey!==target.terms.planKey||r.revision!==target.terms.revision||r.amountMinor!==target.terms.amountMinor.toString()||
    r.currency!==target.terms.currency||r.interval!==target.terms.interval||r.intervalCount!==1||r.active!==true||
    r.productRevision!==target.terms.productRevision||typeof r.providerPlanId!=="string"||!r.providerPlanId||r.providerPlanId.length>255||
    typeof r.observedAtMs!=="number"||!Number.isSafeInteger(r.observedAtMs)||r.observedAtMs<started||r.observedAtMs>Date.now())return null;
  return r.providerPlanId;
}
async function reconcile(store:OperationsAuthorityStore,g:OperatorGrant,database:DatabaseClient<DatabaseSchema>,commandId:string,
  provider:QualifiedPlanApply|undefined,signal:AbortSignal,permitSend:boolean):Promise<Payload>{
  const permission=permitSend?"plan:prepare":"plan:recover";
  const raw=store.value(g,permission,"plan.bound",commandId);if(!raw)return review();
  let bound:BoundRecord;
  try{bound=JSON.parse(raw) as BoundRecord;}catch{return review();}
  if(bound.peer!==g.peer||bound.scopeDigest!==digest(grantScope(g))||bound.restoreEpoch!==g.restoreEpoch||!store.same(g,permission))return {status:"denied"};
  const request={planKey:bound.planKey,approvalRef:bound.ref};
  const approval=currentPlanApproval(store,g,permission,request);
  if(!approval||approval.approvalVersion!==bound.approvalVersion||!store.same(g,"plan:finalize"))return review();
  const read=await runTransaction(database,{maxRetries:0},async tx=>{
    const pinnedRow=await pinned(tx,store,g,permission,commandId,request,approval);
    return {material:pinnedRow.material,scope:pinnedRow.scope,accountVerification:pinnedRow.before,predecessor:await predecessorCurrent(tx,{scope:pinnedRow.scope,terms:pinnedRow.material.terms,predecessor:pinnedRow.material.predecessor})};
  }).catch(()=>null);
  if(!read||read.status!=="committed"||read.cleanupFailed||digest(read.value.material.terms)!==bound.termsDigest)return review();
  const target:PlanDispatchTarget=Object.freeze({commandId,preparationId:read.value.material.preparationId,scope:read.value.scope,
    terms:read.value.material.terms,approvalVersion:approval.approvalVersion,authorityVersion:g.authorityVersion,restoreEpoch:g.restoreEpoch,termsDigest:bound.termsDigest});
  if(store.value(g,permission,"plan.review",commandId))return review();
  const markReview=():Payload=>store.append(g,"plan:finalize","plan.review",commandId,"contradictory_evidence")?review():unknown();
  const terminal=store.value(g,permission,"plan.final",commandId);
  if(terminal){
    try{
      const receipt=JSON.parse(terminal) as {revisionId:string;hash:string};
      const checked=await runTransaction(database,{maxRetries:0},async tx=>{
        const row=await readPlanRevision(tx,target.scope,target.scope.accountId,target.terms.planKey,receipt.revisionId);
        return row.hash===receipt.hash&&store.same(g,permission)&&approvalStill(store,g,permission,request,approval);
      });
      return checked.status==="committed"&&!checked.cleanupFailed&&checked.value?{status:"ok",revisionId:receipt.revisionId}:review();
    }catch{return review();}
  }
  if(!provider)return pending(commandId);
  const sendIdentity=digest([target.scope,target.termsDigest,target.commandId,target.approvalVersion,g.restoreEpoch,read.value.accountVerification]);
  const sent=store.value(g,permission,"plan.send",commandId);
  if(sent&&sent!==sendIdentity)return review();
  if(!sent){
    if(!permitSend||!read.value.predecessor||signal.aborted||!store.same(g,"plan:dispatch")||
       !approvalStill(store,g,permission,request,approval))return pending(commandId);
    // The independent journal is the non-reusable send admission. Claim before
    // wire; a crash or lost ACK burns admission permanently. Never auto-resend.
    if(!store.append(g,"plan:dispatch","plan.send",commandId,sendIdentity))return unknown();
    if(signal.aborted||!store.same(g,"plan:dispatch")||!approvalStill(store,g,permission,request,approval))return unknown();
    try{await provider.send(target,signal);}catch{/* Ambiguous send; independent read may still recover. */}
  }
  if(signal.aborted||!store.same(g,"plan:finalize")||!approvalStill(store,g,permission,request,approval))return unknown();
  const nonce=randomUUID({disableEntropyCache:true}),started=Date.now(),mono=performance.now();
  // A new read ticket is causally after admission and independently durable.
  if(!store.append(g,"plan:finalize","plan.read",nonce,digest([commandId,target.termsDigest,g.authorityVersion,g.restoreEpoch])))return unknown();
  let providerPlanId:string|null,observed:unknown;
  try{observed=await provider.read(target,nonce,signal);providerPlanId=readback(observed,target,nonce,started);}catch{return review();}
  if(signal.aborted||performance.now()-mono>60_000||!store.same(g,"plan:finalize")||
    !approvalStill(store,g,permission,request,approval))return review();
  // A claimed positive with mismatching identity/terms cannot later become a
  // normal automatic completion merely because another read is favorable.
  if(!providerPlanId)return record(observed)?.status==="found"?markReview():review();
  const terms={projectId:target.scope.projectId,environment:target.scope.environment,accountId:target.scope.accountId,providerPlanId,...target.terms,features:[...target.terms.features]};
  const expected=snapshotPlan(terms);
  if(!store.append(g,"plan:finalize","plan.evidence",nonce,digest([commandId,nonce,providerPlanId,expected.hash,g.authorityVersion,g.restoreEpoch])))return unknown();
  const positive=digest([commandId,providerPlanId,expected.hash,target.scope,g.restoreEpoch]);
  const prior=store.value(g,"plan:finalize","plan.positive",commandId);
  if(prior&&prior!==positive)return markReview();
  if(!prior&&!store.append(g,"plan:finalize","plan.positive",commandId,positive))return unknown();
  try{
    const result=await runTransaction(database,{maxRetries:0},async tx=>{
      const row=await pinned(tx,store,g,"plan:finalize",commandId,request,approval);
      if(digest(row.material.terms)!==target.termsDigest||row.before!==read.value.accountVerification||performance.now()-mono>60_000)throw Error("evidence");
      const existing=await tx.db.selectFrom("provider_plans").selectAll().where("project_id","=",target.scope.projectId)
        .where("environment","=",target.scope.environment).where("account_id","=",target.scope.accountId)
        .where("plan_key","=",target.terms.planKey).where("revision","=",target.terms.revision).executeTakeFirst();
      if(existing){
        // Reconcile only the exact immutable winner; never overwrite it.
        const decoded=decodePlan(existing);if(decoded.hash!==expected.hash)throw Error("conflict");
      }else if(!await predecessorCurrent(tx,{scope:row.scope,terms:row.material.terms,predecessor:row.material.predecessor}))throw Error("predecessor");
      if(!await row.current()||signal.aborted||await verifiedAccount(tx,row.scope)!==row.before)throw Error("scope");
      const saved=await persistPlanRevision(tx,terms);
      if(saved.hash!==expected.hash||!await row.current()||signal.aborted||performance.now()-mono>60_000||
         await verifiedAccount(tx,row.scope)!==row.before)throw Error("evidence");
      return {revisionId:saved.id,hash:saved.hash};
    });
    if(result.status!=="committed"||result.cleanupFailed)return unknown();
    if(!store.append(g,"plan:finalize","plan.final",commandId,JSON.stringify(result.value)))return unknown();
    return {status:"ok",revisionId:result.value.revisionId};
  }catch{return unknown();}
}
export async function applyInstalledPlan(store:OperationsAuthorityStore,g:OperatorGrant,database:DatabaseClient<DatabaseSchema>,
  request:PlanReservationRequest,provider:QualifiedPlanApply|undefined,signal:AbortSignal):Promise<Payload>{
  if(!store.same(g,"plan:prepare")||!store.same(g,"plan:dispatch")||!store.same(g,"plan:finalize"))return {status:"denied"};
  const result=await store.fence(g,"plan:prepare",async()=>{
    if(signal.aborted)return {status:"unavailable"} as Payload;
    const approval=currentPlanApproval(store,g,"plan:prepare",request);if(!approval)return {status:"denied"} as Payload;
    const intentKey=digest([g.peer,grantScope(g),request.planKey,request.approvalRef]);
    const existing=store.value(g,"plan:prepare","plan.intent",intentKey);
    if(existing){
      const r=await reconcile(store,g,database,existing,provider,signal,true);
      return ["review_required","outcome_unknown"].includes(r.status)&&store.same(g,"plan:prepare")?{...r,commandId:existing}:r;
    }
    const bound=await prepareInstalledPlanBinding(request,installedPreparation(store,g,database));
    if(bound.status!=="local_binding_pending")return {status:bound.status==="denied"?"denied":bound.status==="outcome_unknown"?"outcome_unknown":"review_required"} as Payload;
    const record:BoundRecord={peer:g.peer,ref:request.approvalRef,planKey:request.planKey,approvalVersion:approval.approvalVersion,
      scopeDigest:digest(grantScope(g)),termsDigest:digest(approval.terms),restoreEpoch:g.restoreEpoch};
    if(!store.append(g,"plan:prepare","plan.bound",bound.commandId,JSON.stringify(record))||
       !store.append(g,"plan:prepare","plan.intent",intentKey,bound.commandId))return unknown();
    const r=await reconcile(store,g,database,bound.commandId,provider,signal,true);
    return ["review_required","outcome_unknown"].includes(r.status)&&store.same(g,"plan:prepare")?{...r,commandId:bound.commandId}:r;
  }).catch(()=>null);
  return result??unknown();
}
export async function recoverInstalledPlan(store:OperationsAuthorityStore,g:OperatorGrant,database:DatabaseClient<DatabaseSchema>,
  commandId:string,provider:QualifiedPlanApply|undefined,signal:AbortSignal):Promise<Payload>{
  if(!store.same(g,"plan:recover")||!store.same(g,"plan:finalize"))return {status:"denied"};
  const r=await store.fence(g,"plan:recover",()=>reconcile(store,g,database,commandId,provider,signal,false)).catch(()=>null);
  return r??unknown();
}
