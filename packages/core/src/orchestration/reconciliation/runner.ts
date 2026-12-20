import { RooqxError } from "../../foundation/errors";
import { acquireLease, releaseLease, heartbeat, withFence, type RepairDb, type RepairScope, type RepairTx, type RepairError, type RepairLease } from "./leases";
import { awaitCancellation, workWindow } from "./policy";

/** Stable class order; the persisted cursor rotates the first admission each invocation. */
export const repairClasses = ["inbox","money","subscriptions","hooks","cleanup"] as const;
export type RepairClass = typeof repairClasses[number];
/** Disjoint counts within the admission limit. Deferred means known work left unsent
 * because the available budget could not cover it; it is not an empty queue or a healed row.
 * A processor that cannot inspect the queue before its deadline can report error:"deadline" without a count.
 */
export interface WorkCounts {processed:number;healed:number;skipped:number;deferred?:number;error:RepairError|null}
type ReportCounts=WorkCounts & {deferred:number};
export interface Backlog {remaining:number;oldestAt:number|null}
export interface WorkContext extends RepairScope {
  readonly limit:number;
  /** Pass to observeResource so polling and scheduled work share both fences. */
  readonly job:RepairLease;
  readonly deadline:number;
  readonly signal:AbortSignal;
  /** In the same transaction as owned row completion, check worker generation and expiry. */
  commit<T>(work:(tx:RepairTx)=>Promise<T>):Promise<T>;
}
export interface RepairProcessor {
  /** Select due and missing-date rows in stable order, honor cancellation, and own row claims. */
  work(context:WorkContext):Promise<WorkCounts>;
  /** Scoped due work, including missing dates and paused accounts. No provider I/O. */
  backlog(scope:RepairScope,signal:AbortSignal):Promise<Backlog>;
}
export type RepairProcessors = Record<RepairClass,RepairProcessor>;
export interface RepairReport extends ReportCounts {
  acquired:boolean;remaining:number|null;backlogAgeMs:number|null;durationMs:number;
  byClass:Record<RepairClass,ReportCounts>;
}

const jobKey="repair:sweep";
const blank=():ReportCounts=>({processed:0,healed:0,skipped:0,deferred:0,error:null});
function validCounts(result:WorkCounts,limit:number):boolean {
  return [result.processed,result.healed,result.skipped,result.deferred??0].every(n=>Number.isSafeInteger(n)&&n>=0) &&
    result.processed+result.skipped+(result.deferred??0)<=limit && result.healed<=result.processed &&
    [null,"partial_failure","deadline","unavailable","rate_limited","review"].includes(result.error);
}

/** Trusted server entry point. At most 25 one-item admissions, with five reserved per class.
 * Processors own row claims, due-time updates, and settlement; no second settlement path here.
 */
export async function runRepair(db:RepairDb,input:RepairScope,processors:RepairProcessors,
  options:{deadline:number;requestMs:number;reserveMs:number;signal?:AbortSignal}):Promise<RepairReport> {
  const scope={...input}, started=Date.now(), {deadline,requestMs,reserveMs}=options;
  const lastStart=workWindow(started,deadline,requestMs,reserveMs);
  const byClass=Object.fromEntries(repairClasses.map(k=>[k,blank()])) as RepairReport["byClass"];
  const report:RepairReport={...blank(),acquired:false,remaining:null,backlogAgeMs:null,durationMs:0,byClass};
  if (started>=lastStart || options.signal?.aborted) return {...report,error:"deadline"};
  const acquired=await acquireLease(db,scope,jobKey);
  if (!acquired) return report;
  const lease=acquired;
  report.acquired=true;
  const controller=new AbortController();
  const timeout=AbortSignal.timeout(Math.max(1,deadline-Date.now()));
  const signal=AbortSignal.any([controller.signal,timeout,...(options.signal?[options.signal]:[])]);
  let heartbeatPending:Promise<void>|undefined;
  const timer=setInterval(()=>{
    if (heartbeatPending || signal.aborted) return;
    heartbeatPending=heartbeat(db,lease).then(owned=>{if(!owned) controller.abort();},()=>controller.abort())
      .finally(()=>{heartbeatPending=undefined;});
  },20000);
  const first=lease.nextClass%repairClasses.length;
  const next=(first+1)%repairClasses.length;
  const order=repairClasses.map((_,i)=>repairClasses[(first+i)%repairClasses.length]!);
  const empty=new Set<RepairClass>();
  let admissions=0;
  const canStart=()=>!signal.aborted && Date.now()<lastStart;
  async function work(kind:RepairClass) {
    admissions++;
    const attemptDeadline=Math.min(deadline-reserveMs,Date.now()+requestMs);
    const attemptSignal=AbortSignal.any([signal,AbortSignal.timeout(Math.max(1,attemptDeadline-Date.now()))]);
    try {
      const result=await awaitCancellation(processors[kind].work({...scope,job:lease,limit:1,deadline:attemptDeadline,signal:attemptSignal,
        commit:callback=>withFence(db,[lease],async tx=>{
          if(attemptSignal.aborted || Date.now()>=attemptDeadline) throw new RooqxError("OUTCOME_UNKNOWN");
          const result=await callback(tx);
          if(attemptSignal.aborted || Date.now()>=attemptDeadline) throw new RooqxError("OUTCOME_UNKNOWN");
          return result;
        })}),attemptSignal);
      if (!validCounts(result,1)) throw new RooqxError("VALIDATION_ERROR");
      const counts=byClass[kind];
      counts.processed+=result.processed;counts.healed+=result.healed;counts.skipped+=result.skipped;
      const deferred=result.deferred??0;
      counts.deferred+=deferred;
      const error=result.error??(deferred>0?"deadline":null);
      if(error) counts.error=error;
      // Budget cannot improve later in the same sweep. Don't repeatedly admit an unsent row.
      if(deferred>0 || error==="deadline" || result.processed+result.skipped===0) empty.add(kind);
    } catch {
      byClass[kind].error=attemptSignal.aborted||Date.now()>=attemptDeadline?"deadline":"unavailable";
      empty.add(kind);
    }
  }
  try {
    // Persist rotation before work starts, so a crash cannot always starve the same class.
    await withFence(db,[lease],async tx=>{
      await tx.db.updateTable("job_leases").set({next_class:next}).where("id","=",lease.id).execute();
    });
    for(let round=0;round<5 && canStart();round++) {
      for(const kind of order) if(canStart() && !empty.has(kind)) await work(kind);
    }
    while(admissions<25 && canStart() && empty.size<5) {
      for(const kind of order) if(admissions<25 && canStart() && !empty.has(kind)) await work(kind);
    }
    let remaining=0, oldest:number|null=null;
    for(const kind of order) {
      if(signal.aborted) break;
      const backlog=await awaitCancellation(processors[kind].backlog(scope,signal),signal);
      if (!Number.isSafeInteger(backlog.remaining) || backlog.remaining<0 ||
        (backlog.oldestAt!==null && !Number.isSafeInteger(backlog.oldestAt))) throw new RooqxError("VALIDATION_ERROR");
      remaining+=backlog.remaining;
      if(backlog.oldestAt!==null) oldest=oldest===null?backlog.oldestAt:Math.min(oldest,backlog.oldestAt);
    }
    if(!signal.aborted) {report.remaining=remaining;report.backlogAgeMs=oldest===null?0:Math.max(0,Date.now()-oldest);}
  } catch {report.error="partial_failure";}
  finally {
    clearInterval(timer);
    await heartbeatPending;
    for(const counts of Object.values(byClass)) {
      report.processed+=counts.processed;report.healed+=counts.healed;report.skipped+=counts.skipped;report.deferred+=counts.deferred;
      if(counts.error) report.error="partial_failure";
    }
    if(signal.aborted) report.error="deadline";
    if(!await releaseLease(db,lease,{nextClass:next,error:report.error})) report.error="unavailable";
    report.durationMs=Date.now()-started;
  }
  return report;
}
