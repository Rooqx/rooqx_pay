import { types } from "node:util";
import { assertUuidV7 } from "../../infra/database/uuid";
import { reservePlanRevision, type PlanReservationContext } from "../../orchestration/plans/reservation";
import { preparePlanRevision, type PlanPreparationRecoveryContext } from "../../orchestration/plans/preparation";
import { bindPlanRevision,loadBoundPlanRevision } from "../../orchestration/plans/binding";
import { exactReservationObject,sameReservationApproval,snapshotReservationApproval,snapshotReservationRequest,snapshotReservationScope,
  type PlanReservationApproval,type PlanReservationRequest } from "../../orchestration/plans/reservation-intent";

/** Independently installed server authorization; neither function is a CLI request field. */
export interface InstalledPlanBinding {
  resolvePreparation(request:PlanReservationRequest):Promise<PlanReservationContext|null>;
  resolveRecovery(commandId:string):Promise<PlanPreparationRecoveryContext|null>;
}
export type InstalledPlanBindingResult =
  | {readonly status:"local_binding_pending";readonly commandId:string;readonly dispatch:"disabled"}
  | {readonly status:"denied"}
  | {readonly status:"unavailable";readonly reason:"invalid_request"|"installed_authority_unavailable"|"local_unavailable"|"stale_predecessor"}
  | {readonly status:"busy"|"conflict"|"outcome_unknown"|"rolled_back"|"recovery_required"|"missing"};
const denied=():InstalledPlanBindingResult=>({status:"denied"});
const missingAuthority=():InstalledPlanBindingResult=>({status:"unavailable",reason:"installed_authority_unavailable"});
type Failure=Exclude<InstalledPlanBindingResult,{status:"local_binding_pending"|"denied"}>;
type StageFailure={status:"busy"|"conflict"|"outcome_unknown"|"rolled_back"|"recovery_required"|"missing"}|
  {status:"unavailable";reason:"invalid_request"|"not_authorized"|"local_unavailable"|"stale_predecessor"};
function project(failure:StageFailure):InstalledPlanBindingResult{
  if(failure.status==="unavailable"){
    if(failure.reason==="not_authorized")return denied();
    return {status:"unavailable",reason:failure.reason};
  }
  return {status:failure.status} satisfies Failure;
}

/**
 * Perform only the three existing local, separately durable checkpoints.
 * Pin the exact approval across them, not just the natural business digest.
 * No retry on an unknown result, no provider call, no terminal success, no
 * price update and no returned lease. Pending binding is NOT an applied plan.
 */
export async function prepareInstalledPlanBinding(input:unknown,installed?:InstalledPlanBinding):Promise<InstalledPlanBindingResult>{
  let request:PlanReservationRequest;
  try{request=snapshotReservationRequest(input);}catch{return {status:"unavailable",reason:"invalid_request"};}
  if(!installed)return missingAuthority();
  let context:PlanReservationContext;
  try{
    const raw=await installed.resolvePreparation(request);
    if(!raw||!exactReservationObject(raw,["scope","database","authorize"])||
      typeof raw.authorize!=="function"||types.isProxy(raw.authorize))return denied();
    const scope=snapshotReservationScope(raw.scope),database=raw.database,authorize=raw.authorize;
    let pinned:PlanReservationApproval|undefined,revoked=false;
    context=Object.freeze({scope,database,async authorize(tx,requestedScope,requested){
      // Once current approval is lost, observe no replacement within this attempt.
      if(revoked)return null;
      try{
        const approval=snapshotReservationApproval(await authorize(tx,requestedScope,requested),scope,request);
        if(pinned&&!sameReservationApproval(pinned,approval)){revoked=true;return null;}
        pinned??=approval;
        return approval;
      }catch{revoked=true;return null;}
    }} satisfies PlanReservationContext);
  }catch{return denied();}
  const reservation=await reservePlanRevision(context,request);
  if(reservation.status!=="reserved")return project(reservation);
  const preparation=await preparePlanRevision(context,request,reservation.lease);
  if(preparation.status!=="prepared")return project(preparation);
  const binding=await bindPlanRevision(context,request,reservation.lease,preparation.preparationId);
  if(binding.status!=="bound")return project(binding);
  return {status:"local_binding_pending",commandId:reservation.lease.commandId,dispatch:"disabled"};
}

/** Independent current recovery authorization, using only the same committed command ID. */
export async function recoverInstalledPlanBinding(command:unknown,installed?:InstalledPlanBinding):Promise<InstalledPlanBindingResult>{
  let id:string;
  try{id=assertUuidV7(command);}catch{return {status:"unavailable",reason:"invalid_request"};}
  if(!installed)return missingAuthority();
  try{
    const context=await installed.resolveRecovery(id);
    if(!context)return denied();
    const result=await loadBoundPlanRevision(context,id);
    if(result.status!=="bound")return project(result);
    return {status:"local_binding_pending",commandId:id,dispatch:"disabled"};
  }catch{return denied();}
}
