const minute = 60000;
const hour = 60*minute;
const offsets = [5*minute,20*minute,80*minute,6*hour,24*hour,48*hour,72*hour];

/** At a local wakeup, independently decide whether review and provider work are due.
 * Use the saved timestamps; a review-only wakeup does not consume a provider observation.
 * Review is idempotent and never implies a definitive financial outcome.
 */
export function observationEligibility(schedule:{providerAt:number;reviewAt:number},now:number):{escalate:boolean;providerDue:boolean} {
  if (![schedule.providerAt,schedule.reviewAt,now].every(Number.isSafeInteger)) throw new RangeError("Invalid observation policy");
  return {escalate:now>=schedule.reviewAt,providerDue:now>=schedule.providerAt};
}

/** Calculate the next unknown-outcome observation in Unix milliseconds.
 * Escalation is a review signal, never verified rejection. Longer method-specific follow-up stays active.
 * nextAt wakes local work; providerAt is the earliest permitted provider read.
 * A local review-only wakeup must retain providerAt, not restart the observation schedule.
 * reviewAt is the fixed 72-hour boundary; after that, escalate is true and follow-up continues.
 * Jitter (0–30 seconds) and retry hints delay only provider eligibility.
 */
export function observationSchedule(firstUncertainty: number, now: number, jitterMs: number,
  followUpMs = 24*hour, retryAfterMs = 0): {nextAt:number;providerAt:number;reviewAt:number;escalate:boolean} {
  if (![firstUncertainty,now,jitterMs,followUpMs,retryAfterMs].every(Number.isSafeInteger) ||
    firstUncertainty>now || jitterMs<0 || jitterMs>30000 || followUpMs<=0 || retryAfterMs<0) throw new RangeError("Invalid observation policy");
  const elapsed = now-firstUncertainty;
  const next = offsets.find(offset=>offset>elapsed);
  const reviewAt=firstUncertainty+72*hour;
  const providerAt=Math.max(next===undefined?now+followUpMs:firstUncertainty+next,now+retryAfterMs)+jitterMs;
  const {escalate}=observationEligibility({providerAt,reviewAt},now);
  // A review wakeup is local only, so neither a provider cooldown nor jitter may postpone it.
  return {nextAt:escalate?providerAt:Math.min(reviewAt,providerAt),providerAt,reviewAt,escalate};
}

/** Latest admissible start in epoch milliseconds, reserving time for a request and its commit. */
export function workWindow(start:number, deadline:number, requestMs:number, reserveMs:number):number {
  if (![start,deadline,requestMs,reserveMs].every(Number.isSafeInteger) || deadline<=start || requestMs<=0 || reserveMs<=0) {
    throw new RangeError("Invalid repair budget");
  }
  return Math.min(start+Math.floor((deadline-start)*0.7),deadline-requestMs-reserveMs);
}

/** Stop waiting at cancellation even if a transport ignores its signal.
 * Late completion is consumed but cannot enter the caller's commit path.
 */
export async function awaitCancellation<T>(work:Promise<T>,signal:AbortSignal):Promise<T> {
  let abort!:()=>void;
  const stopped=new Promise<never>((_resolve,reject)=>{
    abort=()=>reject(new Error("Repair cancelled"));
    signal.addEventListener("abort",abort,{once:true});
    if(signal.aborted)abort();
  });
  try {return await Promise.race([work,stopped]);}
  finally {signal.removeEventListener("abort",abort);}
}
