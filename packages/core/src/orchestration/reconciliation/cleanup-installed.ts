import { sql } from "kysely";
import { RooqxError } from "../../foundation/errors";
import { privacyTransaction } from "../privacy/storage";
import type { RepairDb, RepairScope } from "./leases";
import type { RepairProcessor, WorkCounts } from "./runner";

/** Restricted worker has only procedure execution. The database checks the actual scheduler
 * generation, scope, quota and eligibility inside the mutation transaction. */
export function installedCleanup(runtime: RepairDb, worker: RepairDb, binding: RepairScope & {installationId:string}, epoch:()=>string|null): RepairProcessor {
  const {installationId,projectId,environment}=binding;
  const matches=(s:RepairScope)=>s.projectId===projectId&&s.environment===environment;
  if (runtime.schema!==worker.schema || !installationId) throw new RooqxError("VALIDATION_ERROR");
  return {
    async work(input) {
      const c={...input,job:{...input.job}};
      const nonce=epoch();
      const counts:WorkCounts={processed:0,healed:0,skipped:0,error:null};
      if(!nonce||!matches(c)||c.job.projectId!==c.projectId || c.job.environment!==c.environment ||
        !Number.isSafeInteger(c.limit)||c.limit<1||c.limit>25) return {...counts,error:"unavailable"};
      const stopped=()=>c.signal.aborted||Date.now()>=c.deadline;
      for(let n=0;n<c.limit;n++) {
        if(stopped()) return {...counts,error:"deadline"};
        try {
          const result=await privacyTransaction(worker,async tx=>{
            if(stopped()||epoch()!==nonce) throw new RooqxError("OUTCOME_UNKNOWN");
            const row=(await sql<{result:string}>`SELECT
              ${sql.id(worker.schema,"privacy_cleanup_one")}(${c.projectId}::uuid,${c.environment},
                ${installationId},${c.job.id}::uuid,${c.job.owner}::uuid,${c.job.generation}::bigint,${nonce}::uuid) AS result`.execute(tx.db)).rows[0];
            if(stopped()||epoch()!==nonce||!row) throw new RooqxError("OUTCOME_UNKNOWN");
            return row.result;
          });
          if(result==="empty") break;
          if(result==="changed"){counts.processed++;counts.healed++;}
          else if(result==="retry"){counts.processed++;counts.error="partial_failure";}
          else if(result==="skipped") counts.skipped++;
          else return {...counts,error:"unavailable"};
        } catch {
          // An uncertain acknowledgement cannot authorize a second mutation under stale authority.
          return {...counts,error:stopped()?"deadline":"unavailable"};
        }
      }
      return counts;
    },
    async backlog(input,signal) {
      const scope={...input},nonce=epoch();
      if(!nonce||!matches(scope)||signal.aborted) throw new RooqxError("OUTCOME_UNKNOWN");
      return privacyTransaction(worker,async tx=>{
        const row=(await sql<{remaining:string;oldest_at:Date|null}>`SELECT *
          FROM ${sql.id(worker.schema,"privacy_backlog")}(${scope.projectId}::uuid,${scope.environment},${installationId},${nonce}::uuid)`.execute(tx.db)).rows[0];
        if(signal.aborted||epoch()!==nonce||!row||!Number.isSafeInteger(Number(row.remaining))) throw new RooqxError("OUTCOME_UNKNOWN");
        return {remaining:Number(row.remaining),oldestAt:row.oldest_at?.getTime()??null};
      });
    }
  };
}
