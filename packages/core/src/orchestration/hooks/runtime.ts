import {hookPartition,repairJobKey} from "../reconciliation/ownership";
import { missingDateTurn } from "../../infra/database/queue-turn";
import { sql } from "kysely";
import { RooqxError } from "../../foundation/errors";
import type { DatabaseClient } from "../../infra/database/client";
import type { DatabaseSchema } from "../../infra/database/schema";
import { runTransaction } from "../../infra/database/transaction";
import { bullmq } from "../../infra/queue/bullmq";
import type { DeliverySignal } from "../../infra/queue/bullmq/identity";
import { pollHooks, signalCommittedHook, type HookHandler, type HookPollOptions } from "./index";

/** Select a committed optional signal. PostgreSQL remains the authoritative poller. */
export function selectDueHookSignal(db:DatabaseClient<DatabaseSchema>,scope:Pick<HookPollOptions,"projectId"|"environment"|"checkoutOwner">) {
  return runTransaction(db,{maxRetries:0},async tx=>{
    const missing=await missingDateTurn(tx,scope,scope.checkoutOwner?repairJobKey(scope.checkoutOwner)+":signal":"repair:due:hook-signal");
    const row=await tx.db.selectFrom("hook_deliveries").select("delivery_key")
      .where("project_id","=",scope.projectId).where("environment","=",scope.environment).where(hookPartition("hook_deliveries",scope,scope.checkoutOwner))
      .where("state","in",["pending","failed"])
      .where(eb=>eb.or([eb("next_reconcile_at","is",null),eb("next_reconcile_at","<=",sql<Date>`clock_timestamp()`)]))
      .orderBy(sql`(next_reconcile_at IS NULL) <> ${missing}`).orderBy(sql`coalesce(next_reconcile_at,created_at)`).orderBy("id").limit(1).executeTakeFirst();
    return row ? {projectId:scope.projectId,environment:scope.environment,deliveryKey:row.delivery_key} satisfies DeliverySignal : undefined;
  });
}

/** Scope-bound host delivery lifecycle. The caller owns the database pool and scheduler.
 * Queue acceleration is optional; paused/closed admission affects both Redis and polling.
 */
export function createHookRuntime(db:DatabaseClient<DatabaseSchema>, input:Pick<HookPollOptions,"projectId"|"environment"|"checkoutOwner">,
  destinations:ReadonlyMap<string,HookHandler>, isPaused:()=>boolean, redisUrl?:string, isReady:()=>Promise<boolean>=async()=>true) {
  const scope={projectId:input.projectId,environment:input.environment,...(input.checkoutOwner?{checkoutOwner:input.checkoutOwner}:{})},handlers=new Map(destinations);
  const shutdown=new AbortController();
  const paused=()=>shutdown.signal.aborted || isPaused();
  const poll=async(options:Pick<HookPollOptions,"limit"|"deadline"|"signal"|"deliveryKey">) =>
    pollHooks(db,{...options,...scope,paused:paused()||!await isReady(),signal:AbortSignal.any([shutdown.signal,options.signal])},handlers);
  const queue=bullmq(redisUrl ? {enabled:true,projectId:scope.projectId,environment:scope.environment,redisUrl,
    dispatch:async(data,deadline,signal)=>{
      if(data.projectId!==scope.projectId || data.environment!==scope.environment) throw new RooqxError("VALIDATION_ERROR");
      await poll({limit:1,deadline,signal,deliveryKey:data.deliveryKey});
    }} : {enabled:false});
  return {poll,
    start:()=>queue.start(),
    /** Signal only rows visible in a positively committed scoped read after the financial commit.
     * Failure is harmless: the PostgreSQL poller owns retries, including a lost Redis ACK.
     */
    async signalDue(deadline:number, signal:AbortSignal) {
      if(!redisUrl || paused() || !await isReady() || signal.aborted || Date.now()+1000>=deadline) return "disabled";
      const result=await selectDueHookSignal(db,scope);
      if(result.status!=="committed" || !result.value || paused() || !await isReady() || signal.aborted || Date.now()+1000>=deadline) return "unavailable";
      return signalCommittedHook({...result,value:result.value},value=>queue.enqueue(value));
    },
    async close(){shutdown.abort();await queue.close();}
  };
}
