import {repairJobKey} from "./ownership";
import { installedBacklogStore, type BacklogStore } from "./health";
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
/** Budgeted, scope-bound admission. Processors may not reuse it after cancellation. */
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
/** Sweep outcome and measured backlog; unknown counts remain null. */
export interface RepairReport extends ReportCounts {
  acquired:boolean;remaining:number|null;backlogAgeMs:number|null;durationMs:number;
  byClass:Record<RepairClass,ReportCounts>;
  coverageError?:RepairError|null;
  /** History admissions use money quota, but keep coverage counts and health distinct. */
  coverageCounts?:ReportCounts;
}

const blank=():ReportCounts=>({processed:0,healed:0,skipped:0,deferred:0,error:null});
function validCounts(result:WorkCounts,limit:number):boolean {
  return [result.processed,result.healed,result.skipped,result.deferred??0].every(n=>Number.isSafeInteger(n)&&n>=0) &&
    result.processed+result.skipped+(result.deferred??0)<=limit && result.healed<=result.processed &&
    [null,"partial_failure","deadline","unavailable","rate_limited","review"].includes(result.error);
}

/** Trusted server entry point. At most 25 admissions, five reserved per class before redistribution.
 * Processors own row claims, due-time updates, and settlement; no second settlement path here.
 */
export async function runRepair(db:RepairDb,input:RepairScope,processors:RepairProcessors,
  options:{deadline:number;requestMs:number;reserveMs:number;signal?:AbortSignal;coverage?:(context:WorkContext)=>Promise<WorkCounts>;backlogStore?:BacklogStore}):Promise<RepairReport> {
  const scope={...input}, started=Date.now(), {deadline,requestMs,reserveMs}=options;
  const lastStart=workWindow(started,deadline,requestMs,reserveMs);
  const byClass=Object.fromEntries(repairClasses.map(k=>[k,blank()])) as RepairReport["byClass"];
  const report:RepairReport={...blank(),acquired:false,remaining:null,backlogAgeMs:null,durationMs:0,byClass};
  if (started>=lastStart || options.signal?.aborted) return {...report,error:"deadline"};
  const acquired=await acquireLease(db,scope,repairJobKey(scope.checkoutOwner),90000,0,true);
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
  const maxAdmissions=25;
  // At most one idle probe per class plus the one history probe is free.
  // Bound probes separately so redistributing unused quota cannot spin.
  const maxPasses=maxAdmissions+repairClasses.length+1;
  let passes=0;
  let coveragePending=!!options.coverage,moneyAttempted=false;
  // Persisted generation alternates the first money opportunity across restarts.
  // No separate history quota or in-memory toggle can starve real money.
  const historyFirst=BigInt(lease.generation)%2n===0n;
  const canStart=()=>!signal.aborted && Date.now()<lastStart;
  async function work(kind:RepairClass|"coverage") {
    try {await withFence(db,[lease],async()=>{});}
    catch {controller.abort();return;}
    if(!canStart() || admissions>=maxAdmissions || passes>=maxPasses) return;
    passes++;
    admissions++;
    const attemptDeadline=Math.min(deadline-reserveMs,Date.now()+requestMs);
    const attemptSignal=AbortSignal.any([signal,AbortSignal.timeout(Math.max(1,attemptDeadline-Date.now()))]);
    try {
      const processor=kind==="coverage"?options.coverage!:processors[kind].work.bind(processors[kind]);
      const result=await awaitCancellation(processor({...scope,job:lease,limit:1,deadline:attemptDeadline,signal:attemptSignal,
        commit:callback=>withFence(db,[lease],async tx=>{
          if(attemptSignal.aborted || Date.now()>=attemptDeadline) throw new RooqxError("OUTCOME_UNKNOWN");
          const result=await callback(tx);
          if(attemptSignal.aborted || Date.now()>=attemptDeadline) throw new RooqxError("OUTCOME_UNKNOWN");
          return result;
        })}),attemptSignal);
      if (!validCounts(result,1)) throw new RooqxError("VALIDATION_ERROR");
      if(kind==="coverage") {
        report.coverageError=result.error??((result.deferred??0)>0?"deadline":null);
        report.coverageCounts={...result,deferred:result.deferred??0};
        // Only verified idle discovery is free; unknown/failed work consumes a slot.
        if(result.processed+result.skipped+(result.deferred??0)===0 && !report.coverageError) admissions--;
        return;
      }
      const counts=byClass[kind];
      counts.processed+=result.processed;counts.healed+=result.healed;counts.skipped+=result.skipped;
      const deferred=result.deferred??0;
      counts.deferred+=deferred;
      const error=result.error??(deferred>0?"deadline":null);
      if(error) counts.error=error;
      // Only a successful empty discovery returns a slot. Failures, skipped
      // claims and deferrals may have spent provider or database capacity.
      if(result.processed+result.skipped+deferred===0 && !error) admissions--;
      // Budget cannot improve later in the same sweep. Don't repeatedly admit an unsent row.
      if(deferred>0 || error==="deadline" || result.processed+result.skipped===0) empty.add(kind);
    } catch {
      const error=attemptSignal.aborted||Date.now()>=attemptDeadline?"deadline":"unavailable";
      if(kind==="coverage") {report.coverageError=error;report.coverageCounts={...blank(),error};}
      else {byClass[kind].error=error;empty.add(kind);}
    }
  }
  const eligible=(kind:RepairClass)=>!empty.has(kind) || (kind==="money" && coveragePending);
  async function slot(kind:RepairClass) {
    if(kind==="money" && coveragePending && (historyFirst || moneyAttempted)) {
      coveragePending=false; // at most one bounded discovery per sweep, even if idle
      const before=admissions;
      await work("coverage");
      if(admissions!==before || !canStart()) return;
    }
    if(!empty.has(kind)) {
      if(kind==="money") moneyAttempted=true;
      await work(kind);
    }
  }
  try {
    for(let round=0;round<5 && canStart() && admissions<maxAdmissions;round++) {
      for(const kind of order) if(canStart() && admissions<maxAdmissions && eligible(kind)) await slot(kind);
    }
    while(passes<maxPasses && admissions<maxAdmissions && canStart() && (empty.size<repairClasses.length || coveragePending)) {
      for(const kind of order) if(admissions<maxAdmissions && canStart() && eligible(kind)) await slot(kind);
    }
    // If the sweep cannot reach history, do not report it as a successful check.
    if(options.coverage) {
      if(report.coverageError===undefined) report.coverageError="deadline";
    }
    let remaining=0, oldest:number|null=null;
    for(const kind of order) {
      if(signal.aborted) break;
      const backlog=await awaitCancellation(processors[kind].backlog(scope,signal),signal);
      if (!Number.isSafeInteger(backlog.remaining) || backlog.remaining<0 ||
        (backlog.oldestAt!==null && !Number.isSafeInteger(backlog.oldestAt))) throw new RooqxError("VALIDATION_ERROR");
      remaining+=backlog.remaining;
      if(!Number.isSafeInteger(remaining)) throw new RooqxError("VALIDATION_ERROR");
      if(backlog.oldestAt!==null) oldest=oldest===null?backlog.oldestAt:Math.min(oldest,backlog.oldestAt);
    }
    if(!signal.aborted) {
      report.remaining=remaining;
      report.backlogAgeMs=await withFence(db,[lease],async tx=>{
        if(signal.aborted || Date.now()>=deadline) throw new RooqxError("OUTCOME_UNKNOWN");
        const measuredAt=await tx.readClockTimestamp();
        await (options.backlogStore??installedBacklogStore).write(tx,scope,{measuredAt,oldestDueAt:oldest===null?null:new Date(oldest),remaining});
        if(signal.aborted || Date.now()>=deadline) throw new RooqxError("OUTCOME_UNKNOWN");
        return oldest===null?(remaining===0?0:null):Math.max(0,measuredAt.getTime()-oldest);
      });
      if(remaining>0 && admissions<maxAdmissions && !canStart()) report.error="deadline";
    }
  } catch {
    report.error="partial_failure";
    report.remaining=null;report.backlogAgeMs=null;
    // Unknown is not empty. Do not overwrite a sample if the run lost ownership
    // or was cancelled, and do not retry a failed storage operation.
  }
  finally {
    clearInterval(timer);
    await heartbeatPending;
    for(const counts of Object.values(byClass)) {
      report.processed+=counts.processed;report.healed+=counts.healed;report.skipped+=counts.skipped;report.deferred+=counts.deferred;
      if(counts.error) report.error="partial_failure";
    }
    if(report.coverageCounts) {
      report.processed+=report.coverageCounts.processed;report.healed+=report.coverageCounts.healed;
      report.skipped+=report.coverageCounts.skipped;report.deferred+=report.coverageCounts.deferred;
    }
    if(signal.aborted) report.error="deadline";
    // A recorded operator review is a successful scheduler action, not proof
    // of complete provider history. Its gap remains visible in coverage health.
    // A failed or unsent history check must not refresh the sweep success time.
    const historyFailure=report.coverageError==="review"?null:report.coverageError;
    if(!await releaseLease(db,lease,{nextClass:next,error:report.error??historyFailure??null})) report.error="unavailable";
    report.durationMs=Date.now()-started;
  }
  return report;
}
