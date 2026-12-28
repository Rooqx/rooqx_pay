import type { DatabaseClient } from "../../infra/database/client";
import type { DatabaseSchema } from "../../infra/database/schema";
import type { OperationsAuthorityStore,OperatorGrant } from "../../infra/database/operations-authority";
import { record } from "../../infra/database/operations-protocol";
import { snapshotReservationApproval,type PlanReservationScope,type PlanReservationRequest } from "../../orchestration/plans/reservation-intent";
import type { PlanComparisonApproval,PlanReadTarget,PlanReadEvidence } from "../../orchestration/plans/compare";
import type { InstalledPlanBinding } from "./plan-binding";
import type { InstalledPlanComparison } from "./plan-comparison";

export function grantScope(g:OperatorGrant):PlanReservationScope{
  return Object.freeze({installationId:g.installationId,operatorId:g.actor,projectId:g.projectId,environment:g.environment,
    accountId:g.accountId,provider:g.provider,merchantRef:g.merchantRef});
}
function amount(raw:unknown):bigint{
  if(typeof raw!=="string"||!/^(0|[1-9][0-9]{0,18})$/.test(raw))throw Error("invalid amount");
  return BigInt(raw);
}
export function installedPreparation(store:OperationsAuthorityStore,grant:OperatorGrant,database:DatabaseClient<DatabaseSchema>):InstalledPlanBinding{
  const scope=grantScope(grant);
  return {
    async resolvePreparation(request){
      if(!store.same(grant,"plan:prepare"))return null;
      return {scope,database,async authorize(_tx,_scope,r){
        try{
          if(!store.same(grant,"plan:prepare")||r.planKey!==request.planKey||r.approvalRef!==request.approvalRef)return null;
          const approved=record(store.approval(grant,"plan:prepare","plan.apply",r.approvalRef)),terms=record(approved?.terms);
          if(!approved||!terms)return null;
          return snapshotReservationApproval({...approved,scope,planKey:r.planKey,approvalRef:r.approvalRef,terms:{...terms,amountMinor:amount(terms.amountMinor)}},scope,r);
        }catch{return null;}
      }};
    },
    async resolveRecovery(commandId){
      if(!store.same(grant,"plan:recover")||!store.value(grant,"plan:recover","plan.bound",commandId))return null;
      return {scope,database,async authorizeRecovery(_tx,_scope,id){return id===commandId&&store.same(grant,"plan:recover")&&!!store.value(grant,"plan:recover","plan.bound",id);}};
    }
  };
}
export interface QualifiedPlanReader {read(target:PlanReadTarget,signal:AbortSignal):Promise<PlanReadEvidence>}
export function installedComparison(store:OperationsAuthorityStore,grant:OperatorGrant,database:DatabaseClient<DatabaseSchema>,
  reader:QualifiedPlanReader|undefined,signal:AbortSignal):InstalledPlanComparison{
  const scope=grantScope(grant);
  return {async resolveComparison(request){
    if(!store.same(grant,"plan:compare")||!reader)return null;
    return {scope,database,async authorize(_scope,r){
      try{
        if(signal.aborted||!store.same(grant,"plan:compare"))return null;
        const approved=record(store.approval(grant,"plan:compare","plan.compare",request.revisionId)),terms=record(approved?.terms);
        if(!approved||!terms||r.revisionId!==request.revisionId||r.planKey!==request.planKey)return null;
        // Existing comparePlan independently validates and snapshots the exact approval and terms.
        return {...approved,scope,planKey:r.planKey,revisionId:r.revisionId,terms:{...terms,projectId:scope.projectId,environment:scope.environment,
          accountId:scope.accountId,amountMinor:amount(terms.amountMinor)}} as unknown as PlanComparisonApproval;
      }catch{return null;}
    },readQualifiedPlan:async target=>{
      if(signal.aborted||!store.same(grant,"plan:compare"))return {status:"unavailable"};
      return reader.read(target,signal);
    }};
  }};
}
/** Resolve exact immutable approval again for the dispatch and finalization fence. */
export function currentPlanApproval(store:OperationsAuthorityStore,grant:OperatorGrant,permission:string,request:PlanReservationRequest){
  try{
    const raw=record(store.approval(grant,permission,"plan.apply",request.approvalRef)),terms=record(raw?.terms);
    if(!raw||!terms)return null;
    const scope=grantScope(grant);
    const approval=snapshotReservationApproval({...raw,scope,planKey:request.planKey,approvalRef:request.approvalRef,terms:{...terms,amountMinor:amount(terms.amountMinor)}},scope,request);
    return approval.expiresAtMs>Date.now()?approval:null;
  }catch{return null;}
}
