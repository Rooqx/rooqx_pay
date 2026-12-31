import {repairJobKey} from "./ownership";
import { coverageHealth } from "./coverage";
import { installedBacklogStore, type BacklogStore, type BacklogSample } from "./health";
import { committed } from "../webhooks/inbox";
import { RooqxError } from "../../foundation/errors";
import type { RepairDb, RepairScope } from "./leases";
import type { RepairReport } from "./runner";

/** Allowlisted public run summary. Null remaining means the backlog could not be measured. */
export interface RecoveryCounts {
  processed:number;healed:number;skipped:number;remaining:number|null;durationMs:number;partialFailures:number;
}

/** Trusted local entry point, shared by both HTTP schedulers. Default runtime is 30 seconds. */
export function createRecoveryService(sweep:(budget:{deadline:number;requestMs:number;reserveMs:number;signal?:AbortSignal})=>Promise<RepairReport>) {
  return async(signal?:AbortSignal):Promise<RecoveryCounts>=>{
    const report=await sweep({deadline:Date.now()+30000,requestMs:16000,reserveMs:1000,...(signal?{signal}:{})});
    const failed=Object.values(report.byClass).filter(c=>c.error!==null).length;
    return {processed:report.processed,healed:report.healed,skipped:report.skipped,remaining:report.remaining,
      durationMs:report.durationMs,partialFailures:Math.max(failed,report.error?1:0)+(report.coverageError?1:0)};
  };
}

/** Doctor/dashboard seam: health is anchored only to successful finishes, never a new start.
 * The caller supplies its configured scheduler interval in milliseconds.
 */
export async function recoveryHealth(db:RepairDb,scope:RepairScope,expectedIntervalMs:number,backlogStore?:BacklogStore) {
  if(!Number.isSafeInteger(expectedIntervalMs)||expectedIntervalMs<=0) throw new RooqxError("VALIDATION_ERROR");
  let backlog:BacklogSample|null=null,backlogUnavailable=false;
  try{backlog=await committed(db,tx=>(backlogStore??installedBacklogStore).read(tx,scope));}
  catch{backlogUnavailable=true;}
  return committed(db,async tx=>{
    const row=await tx.db.selectFrom("job_leases").select(["started_at","last_success_at","last_error_code"])
      .where("project_id","=",scope.projectId).where("environment","=",scope.environment)
      .where("job_key","=",repairJobKey(scope.checkoutOwner)).executeTakeFirst();
    const now=await tx.readClockTimestamp();
    const lastSuccessAt=row?.last_success_at??null;
    const coverage=await coverageHealth(tx,scope);
    return {coverage,backlog,backlogUnavailable,backlogSampleAgeMs:backlog?Math.max(0,now.getTime()-backlog.measuredAt.getTime()):null,
      backlogStale:backlog===null || now.getTime()-backlog.measuredAt.getTime()>expectedIntervalMs,expectedIntervalMs,lastStartedAt:row?.started_at??null,lastSuccessAt,
      hasError:!!row?.last_error_code,healthy:lastSuccessAt!==null && now.getTime()-lastSuccessAt.getTime()<=expectedIntervalMs};
  });
}
