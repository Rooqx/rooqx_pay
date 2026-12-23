import type { RepairScope, RepairTx } from "./leases";
import type { Backlog, RepairProcessor, WorkContext, WorkCounts } from "./runner";

/** A stable, non-secret cleanup row reference. */
export interface CleanupTarget {
  kind:"capability"|"session"|"network"|"cache"|"diagnostic"|"contact";
  id:string;
  dueAt:number;
}
/** All mutations participate in the caller's fence; adapters must serialize with hold changes.
 * Absent schema support must throw, not return an empty queue.
 */
export interface CleanupStore {
  next(tx:RepairTx,scope:RepairScope):Promise<CleanupTarget|null>;
  apply(tx:RepairTx,scope:RepairScope,target:CleanupTarget):Promise<boolean>;
  retry(tx:RepairTx,scope:RepairScope,target:CleanupTarget):Promise<void>;
  backlog(scope:RepairScope,signal:AbortSignal):Promise<Backlog>;
}
function stopped(context:WorkContext) {
  return context.signal.aborted || Date.now()>=context.deadline;
}
/** Bounded cleanup admission using the existing runner's transaction and generation fence. */
export function createCleanupProcessor(store:CleanupStore):RepairProcessor {
  return {
    async work(context) {
      const result:WorkCounts={processed:0,healed:0,skipped:0,error:null};
      if(!Number.isSafeInteger(context.limit)||context.limit<1||context.limit>25) return {...result,error:"unavailable"};
      const scope={projectId:context.projectId,environment:context.environment};
      for(let i=0;i<context.limit;i++) {
        if(stopped(context)) return {...result,error:"deadline"};
        let target:CleanupTarget|null=null;
        try {
          const applied=await context.commit(async tx=>{
            if(stopped(context)) throw new Error("deadline");
            target=await store.next(tx,scope);
            if(stopped(context)) throw new Error("deadline");
            const changed=target===null?null:await store.apply(tx,scope,target);
            if(stopped(context)) throw new Error("deadline");
            return changed;
          });
          if(applied===null) break;
          if(applied) {result.processed++;result.healed++;}
          else result.skipped++;
        } catch {
          if(stopped(context)) return {...result,error:"deadline"};
          result.error="partial_failure";
          if(target===null) break;
          // A lost commit reply may hide success. Retry storage must not recreate completed work.
          try {
            const failed=target;
            await context.commit(async tx=>{if(stopped(context)) throw new Error("deadline");await store.retry(tx,scope,failed);if(stopped(context)) throw new Error("deadline");});
          } catch { return {...result,error:stopped(context)?"deadline":"unavailable"}; }
          result.processed++;
        }
      }
      return result;
    },
    backlog(scope,signal) {return store.backlog(scope,signal);}
  };
}
