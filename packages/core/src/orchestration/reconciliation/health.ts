import {repairJobKey} from "./ownership";
import { RooqxError } from "../../foundation/errors";
import { encodePgInt8 } from "../../infra/database/codecs";
import type { RepairScope, RepairTx } from "./leases";

/** Exact database-time sample, distinct from job success. Null remaining means unknown;
 * zero means measured empty, and positive counts carry the oldest due time when known.
 */
export interface BacklogSample {
  measuredAt:Date;
  oldestDueAt:Date|null;
  remaining:number|null;
}

/** Trusted storage contract for the schema owner. Both operations are database-only;
 * write participates in the caller's fenced transaction and cannot commit independently.
 * Installed storage uses migration 002; missing storage is an error, never zero.
 */
export interface BacklogStore {
  write(tx:RepairTx,scope:RepairScope,sample:BacklogSample):Promise<void>;
  read(tx:RepairTx,scope:RepairScope):Promise<BacklogSample|null>;
}

/** Scoped store using the caller's fenced transaction. */
export const installedBacklogStore:BacklogStore={
  async write(tx,scope,sample) {
    if(sample.remaining===null || !Number.isSafeInteger(sample.remaining) || sample.remaining<0)
      throw new RooqxError("VALIDATION_ERROR");
    await tx.db.updateTable("job_leases").set({backlog_measured_at:sample.measuredAt,
      backlog_oldest_due_at:sample.oldestDueAt,backlog_remaining:encodePgInt8(BigInt(sample.remaining))})
      .where("project_id","=",scope.projectId).where("environment","=",scope.environment)
      .where("job_key","=",repairJobKey(scope.checkoutOwner)).returning("id").executeTakeFirstOrThrow();
  },
  async read(tx,scope) {
    const row=await tx.db.selectFrom("job_leases").select(["backlog_measured_at","backlog_oldest_due_at","backlog_remaining"])
      .where("project_id","=",scope.projectId).where("environment","=",scope.environment)
      .where("job_key","=",repairJobKey(scope.checkoutOwner)).executeTakeFirst();
    if(!row?.backlog_measured_at) return null;
    const remaining=row.backlog_remaining===null?null:Number(row.backlog_remaining);
    if(remaining===null || !Number.isSafeInteger(remaining) || remaining<0) throw new RooqxError("VALIDATION_ERROR");
    return {measuredAt:row.backlog_measured_at,oldestDueAt:row.backlog_oldest_due_at,remaining};
  }
};
