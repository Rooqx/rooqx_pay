import { ProviderTransportError } from "../../infra/providers/http-client";
import { awaitCancellation } from "./policy";
import { RooqxError } from "../../foundation/errors";
import { acquireLease, releaseLease, resourceKey, observationAdmissionGapMs, withFence, type RepairDb, type RepairLease, type RepairScope, type RepairTx } from "./leases";

/** Canonical provider identity, resolved from trusted local records before polling or cron. */
export interface ResourceIdentity {accountId:string;kind:string;originalId:string}
/** Only verified evidence may be passed to settlement. Unknown or conflicting evidence is reviewable. */
export type Observation<T> =
  | {kind:"verified";value:T}
  | {kind:"unavailable"|"review"}
  | {kind:"rate_limited";retryAfterMs:number};

/** Shared pull/cron observation path. Read is outside DB locks and must honor cancellation.
 * Apply is database-only and must recheck original identity and domain state under canonical locks.
 * A losing caller reads current local state instead of starting a second provider request.
 */
export async function observeResource<T>(db:RepairDb, input:RepairScope, identity:ResourceIdentity,
  options:{deadline:number;reserveMs:number;signal?:AbortSignal;job?:RepairLease;additionalFences?:readonly RepairLease[]},
  read:(context:{identity:Readonly<ResourceIdentity>;deadline:number;signal:AbortSignal})=>Promise<Observation<T>>,
  apply:(tx:RepairTx,result:Observation<T>)=>Promise<void>):Promise<"busy"|"applied"> {
  const scope={...input}, resource={...identity};
  const {deadline,reserveMs,signal,job}=options;
  const extra=options.additionalFences??[];
  if (!Number.isSafeInteger(deadline) || !Number.isSafeInteger(reserveMs) || reserveMs<=0 ||
    !resource.accountId || !resource.kind || !resource.originalId ||
    (job && (job.projectId!==scope.projectId || job.environment!==scope.environment))) throw new RooqxError("VALIDATION_ERROR");
  if (signal?.aborted || deadline-Date.now()<=reserveMs) return "busy";
  const ttl=Math.min(3600000,deadline-Date.now()+reserveMs);
  // Account admission is shared across processes as well as resource admission.
  const account=await acquireLease(db,scope,resourceKey(resource.accountId,"account",""),ttl,observationAdmissionGapMs.account);
  if (!account) return "busy";
  let claim:RepairLease|null=null, cooldown=0, abandon=false, cooldownCommitted=false;
  try {
    claim=await acquireLease(db,scope,resourceKey(resource.accountId,resource.kind,resource.originalId),ttl,observationAdmissionGapMs.resource);
    if (!claim || signal?.aborted || deadline-Date.now()<=reserveMs) return "busy";
    const transportDeadline=deadline-reserveMs;
    const timeout=AbortSignal.timeout(Math.max(1,transportDeadline-Date.now()));
    const cancellation=signal ? AbortSignal.any([signal,timeout]) : timeout;
    // Verify ownership again after admission lock waits, before starting any network work.
    await withFence(db,[...(job?[job]:[]),...extra,account,claim],async()=>{});
    if(cancellation.aborted || Date.now()>=transportDeadline) return "busy";
    let result:Observation<T>;
    try { result=await awaitCancellation(read({identity:resource,deadline:transportDeadline,signal:cancellation}),cancellation); }
    catch (error) {
      // A noncooperative read may still be in flight. Leave its claims to expire.
      if(cancellation.aborted || Date.now()>=transportDeadline){
        abandon=true;
        // Reserve is for the safe unknown disposition, not more network time.
        // An externally cancelled or expired owner must not commit even that.
        if(signal?.aborted || Date.now()>=deadline) throw new RooqxError("OUTCOME_UNKNOWN");
        result={kind:"unavailable"};
      } else {
        result=error instanceof ProviderTransportError && error.category==="ProviderRateLimitError"
        ? {kind:"rate_limited",retryAfterMs:error.retryAfterMs??60000}:error instanceof RooqxError && error.code==="UNSUPPORTED_CAPABILITY"?{kind:"review"}:{kind:"unavailable"};
      }
    }
    if (result.kind==="rate_limited") {
      cooldown=Number.isSafeInteger(result.retryAfterMs) && result.retryAfterMs>=0 ? Math.min(8_640_000_000_000_000-Date.now()-60_000,result.retryAfterMs) : 60000;
      result={kind:"rate_limited",retryAfterMs:cooldown};
    }
    if (signal?.aborted || Date.now()>=deadline) {
      if(cancellation.aborted) abandon=true;
      throw new RooqxError("OUTCOME_UNKNOWN");
    }
    if (timeout.aborted || Date.now()>=transportDeadline) {
      // Do not accept evidence arriving beyond the transport budget, even if the
      // provider ignores cancellation. Keep both leases alive through their TTL.
      abandon=true;
      if(result.kind!=="rate_limited") result={kind:"unavailable"};
    }
    await withFence(db,[...(job?[job]:[]),...extra,account,claim],async tx=>{
      if (signal?.aborted || Date.now()>=deadline) throw new RooqxError("OUTCOME_UNKNOWN");
      await apply(tx,result);
      // Persist the account cooldown in the same fenced commit as the read disposition.
      // A worker crash after commit cannot shorten the provider retry hint.
      if(cooldown>0) {
        const now=await tx.readClockTimestamp();
        await tx.db.updateTable("job_leases").set({lease_owner:null,lease_until:new Date(Math.min(8_640_000_000_000_000,now.getTime()+cooldown))})
          .where("id","=",account.id).execute();
      }
      if (signal?.aborted || Date.now()>=deadline) throw new RooqxError("OUTCOME_UNKNOWN");
    });
    cooldownCommitted=cooldown>0;
    return "applied";
  } finally {
    // A replacement may already own either row; release never clears its generation.
    if (!abandon) {
      try {if (claim) await releaseLease(db,claim);}
      finally {if(!cooldownCommitted) await releaseLease(db,account,undefined,cooldown);}
    }
  }
}
