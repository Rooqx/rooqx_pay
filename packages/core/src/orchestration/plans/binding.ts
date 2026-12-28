import { types } from "node:util";
import { sql } from "kysely";
import { RooqxError, isRooqxError } from "../../foundation/errors";
import type { DatabaseClient } from "../../infra/database/client";
import type { DatabaseSchema } from "../../infra/database/schema";
import { runTransaction } from "../../infra/database/transaction";
import { assertUuidV7, generateUuidV7 } from "../../infra/database/uuid";
import { preparePossibleSend, type CommandLease } from "../idempotency/commands";
import { hashIntent } from "../idempotency/intent";
import { bounded, commandQuery, leaseSnapshot, preparationQuery, sameActiveOwner,
  type PlanPreparationRecoveryContext } from "./preparation";
import { decodePreparation, locallyClaimed, matchesReservation, type PreparedPlanRevision } from "./preparation-material";
import { exactReservationObject, sameReservationApproval, snapshotReservationApproval, snapshotReservationRequest,
  snapshotReservationScope, type PlanReservationRequest, type PlanReservationScope } from "./reservation-intent";
import { lockReservationPlan, predecessorCurrent, verifiedAccount, type PlanReservationContext } from "./reservation";

type Failure = {readonly status:"unavailable"; readonly reason:"invalid_request"|"not_authorized"|"local_unavailable"|"stale_predecessor"} |
  {readonly status:"busy"|"conflict"|"outcome_unknown"|"rolled_back"|"recovery_required"};
export type PlanBindingResult = Failure | {readonly status:"bound"; readonly preparationId:string; readonly dispatch:"disabled"};
export type BoundPlanLoadResult = Failure | {readonly status:"missing"} |
  {readonly status:"bound"; readonly material:PreparedPlanRevision; readonly dispatch:"disabled"};
const unavailable = (reason:Extract<Failure,{status:"unavailable"}>["reason"]):Failure=>({status:"unavailable",reason});

/** Atomically associate the exact prepared resource; no provider or dispatch capability exists here. */
export async function bindPlanRevision(context:PlanReservationContext,input:unknown,confirmedLease:CommandLease,
  preparationIdInput:unknown):Promise<PlanBindingResult> {
  let scope:PlanReservationScope,request:PlanReservationRequest,lease:CommandLease,preparationId:string;
  let database:DatabaseClient<DatabaseSchema>,authorize:PlanReservationContext["authorize"];
  try {
    if (!exactReservationObject(context,["scope","database","authorize"]) ||
      typeof context.authorize!=="function" || types.isProxy(context.authorize)) return unavailable("invalid_request");
    scope=snapshotReservationScope(context.scope);request=snapshotReservationRequest(input);
    lease=leaseSnapshot(confirmedLease,scope);preparationId=assertUuidV7(preparationIdInput);
    database=context.database;authorize=context.authorize;
  } catch {return unavailable("invalid_request");}
  let rejected:Failure|undefined;
  const reject=(failure:Failure):never=>{rejected=failure;throw new RooqxError("VALIDATION_ERROR");};
  try {
    const result=await runTransaction(database,{maxRetries:0},async tx=>{
      await bounded(tx);
      const resolve=async()=>{
        try {
          const fresh=snapshotReservationApproval(await authorize(tx,scope,request),scope,request);
          return fresh.expiresAtMs>(await tx.readClockTimestamp()).getTime()?fresh:undefined;
        } catch {return undefined;}
      };
      const approved=await resolve();
      if(!approved)return unavailable("not_authorized");
      const account=await verifiedAccount(tx,scope);
      if(account===undefined)return unavailable("not_authorized");
      const reauthorize=async()=>{
        const fresh=await resolve();
        if(!fresh || !sameReservationApproval(approved,fresh) || await verifiedAccount(tx,scope)!==account ||
          fresh.expiresAtMs<=(await tx.readClockTimestamp()).getTime())reject(unavailable("not_authorized"));
      };
      // Lock before checking either presence or negative state; helper will reacquire the same row.
      const command=await commandQuery(tx,scope,lease.commandId).forUpdate().executeTakeFirst();
      await reauthorize();
      if(!command || !locallyClaimed(command))return reject({status:"recovery_required"});
      if(!matchesReservation(command,approved))return reject({status:"conflict"});
      const owner=await sameActiveOwner(tx,command,lease);
      await reauthorize();
      if(!owner)return reject(unavailable("not_authorized"));
      const active=async()=>{
        const current=await commandQuery(tx,scope,lease.commandId).executeTakeFirst();
        await reauthorize();
        if(!current || current.generation!==lease.generation || current.lease_owner!==lease.owner ||
          current.lease_until===null || current.lease_until<=await tx.readClockTimestamp())reject({status:"busy"});
      };
      const predecessor=async()=>{
        const current=await predecessorCurrent(tx,approved);
        await reauthorize();
        if(!current)reject(unavailable("stale_predecessor"));
        await active();
      };
      const resource=await preparePossibleSend(tx,lease,async(t,commandId)=>{
        await reauthorize();
        const row=await preparationQuery(t,commandId).executeTakeFirst();
        await reauthorize();
        if(!row || row.id!==preparationId)return reject({status:"conflict"});
        const material=decodePreparation(row,command,scope);
        await lockReservationPlan(t,scope,material.terms.planKey);
        await reauthorize();
        await predecessor();
        await t.db.insertInto("plan_bindings").values({
          command_id:commandId,preparation_id:material.preparationId,project_id:scope.projectId,environment:scope.environment,
          account_id:scope.accountId,installation_id:scope.installationId,provider:scope.provider,plan_key:row.plan_key,
          revision:row.revision,format_version:row.format_version,hash_version:row.hash_version,request_hash:row.request_hash,
          actor_ref:scope.operatorId,generation:lease.generation,lease_owner:lease.owner,verified_at:account,
          approval_digest:hashIntent({terms:{approvalRef:approved.approvalRef,approvalVersion:approved.approvalVersion,
            expiresAtMs:approved.expiresAtMs,actorRef:scope.operatorId}})
        }).execute();
        await predecessor();
        return material.preparationId;
      });
      await predecessor();
      await tx.db.insertInto("audit_logs").values({id:generateUuidV7(),project_id:scope.projectId,environment:scope.environment,
        action:"plan.binding",actor_ref:scope.operatorId,command_ref:command.id,resource_ref:resource,
        correlation_id:generateUuidV7(),reason_code:"local_binding_only",outcome:"bound_no_dispatch"}).execute();
      // Force final-state checks now; any lock/constraint wait is followed by another authority fence.
      await sql`SET CONSTRAINTS ALL IMMEDIATE`.execute(tx.db);
      await predecessor();
      await reauthorize();
      await active();
      return {status:"bound",preparationId:resource,dispatch:"disabled"} as const;
    });
    if(result.status==="outcome_unknown" || (result.status==="committed" && result.cleanupFailed))return {status:"outcome_unknown"};
    if(result.status==="rolled_back")return {status:"rolled_back"};
    return result.value;
  } catch(error) {
    if(isRooqxError(error) && error.code==="OUTCOME_UNKNOWN")return {status:"outcome_unknown"};
    if(isRooqxError(error) && error.code==="IDEMPOTENCY_IN_PROGRESS")return {status:"busy"};
    return rejected??unavailable("local_unavailable");
  }
}

/** Independent, current host authorization; status recovery never claims or renews a lease. */
export async function loadBoundPlanRevision(context:PlanPreparationRecoveryContext,committedCommandId:unknown):Promise<BoundPlanLoadResult> {
  let scope:PlanReservationScope,commandId:string,database:DatabaseClient<DatabaseSchema>;
  let authorize:PlanPreparationRecoveryContext["authorizeRecovery"];
  try {
    if(!exactReservationObject(context,["scope","database","authorizeRecovery"]) ||
       typeof context.authorizeRecovery!=="function" || types.isProxy(context.authorizeRecovery))return unavailable("invalid_request");
    scope=snapshotReservationScope(context.scope);commandId=assertUuidV7(committedCommandId);
    database=context.database;authorize=context.authorizeRecovery;
  } catch {return unavailable("invalid_request");}
  try {
    const result=await runTransaction(database,{maxRetries:0},async tx=>{
      await bounded(tx);
      const permitted=async()=>{try{return await authorize(tx,scope,commandId)===true;}catch{return false;}};
      if(!await permitted())return unavailable("not_authorized");
      const account=await verifiedAccount(tx,scope);
      if(account===undefined)return unavailable("not_authorized");
      const current=async()=>await permitted() && await verifiedAccount(tx,scope)===account;
      const command=await commandQuery(tx,scope,commandId).forUpdate().executeTakeFirst();
      if(!await current())return unavailable("not_authorized");
      if(!command)return unavailable("local_unavailable");
      const binding=await tx.db.selectFrom("plan_bindings").selectAll().where("command_id","=",commandId).executeTakeFirst();
      if(!await current())return unavailable("not_authorized");
      if(!binding) return locallyClaimed(command)?{status:"missing"} as const:{status:"recovery_required"} as const;
      const row=await preparationQuery(tx,commandId).executeTakeFirst();
      if(!await current())return unavailable("not_authorized");
      if(!row || command.resource_id!==binding.preparation_id || binding.preparation_id!==row.id ||
        command.outcome!==null || (command.state!=="pending" && command.state!=="review") ||
        binding.project_id!==row.project_id || binding.environment!==row.environment || binding.account_id!==row.account_id ||
        binding.installation_id!==row.installation_id || binding.provider!==row.provider || binding.plan_key!==row.plan_key ||
        binding.revision!==row.revision || binding.format_version!==row.format_version || binding.hash_version!==row.hash_version ||
        binding.request_hash!==row.request_hash) return {status:"recovery_required"} as const;
      const material=decodePreparation(row,command,scope);
      await lockReservationPlan(tx,scope,material.terms.planKey);
      if(!await current())return unavailable("not_authorized");
      const predecessor=await predecessorCurrent(tx,{scope,terms:material.terms,predecessor:material.predecessor});
      if(!await current())return unavailable("not_authorized");
      if(command.state==="review")return {status:"recovery_required"} as const;
      if(!predecessor)return unavailable("stale_predecessor");
      return {status:"bound",material,dispatch:"disabled"} as const;
    });
    if(result.status==="outcome_unknown" || (result.status==="committed" && result.cleanupFailed))return {status:"outcome_unknown"};
    if(result.status==="rolled_back")return {status:"rolled_back"};
    return result.value;
  } catch(error) {
    return isRooqxError(error)&&error.code==="OUTCOME_UNKNOWN"?{status:"outcome_unknown"}:unavailable("local_unavailable");
  }
}
