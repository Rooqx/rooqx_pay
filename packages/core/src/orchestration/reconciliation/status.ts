import { createHash, createHmac } from "node:crypto";
import { isIP } from "node:net";
import { sql } from "kysely";
import type { ObservationTarget } from "../../domain/settlement";
import { RooqxError } from "../../foundation/errors";
import { generateUuidV7 } from "../../infra/database/uuid";
import { committed } from "../webhooks/inbox";
import type { RepairDb, RepairScope, RepairTx } from "./leases";

/** Presentation only. A host must never use this value as fulfillment authority. */
export interface StatusResult {
  state:"pending"|"completed"|"expired"|"cancelled";
  pollAfterMs:number|null;
}

/** Capability issuer contract: encode 32 random bytes as canonical unpadded base64url,
 * and persist SHA-256 of that exact presented string, never the bearer itself.
 */
export function checkoutCapabilityDigest(token:string):Buffer|null {
  if(!/^[A-Za-z0-9_-]{43}$/.test(token) || Buffer.from(token,"base64url").toString("base64url")!==token) return null;
  return createHash("sha256").update(token).digest();
}

async function admit(tx:RepairTx,scope:RepairScope,action:string,key:Buffer,limit:number) {
  // Serialize separate instances before counting; transaction locks never span provider I/O.
  const lock=key.readBigInt64BE().toString();
  await sql`SELECT pg_advisory_xact_lock(${lock}::bigint)`.execute(tx.db);
  const now=await tx.readClockTimestamp();
  const count=await tx.db.selectFrom("login_attempts").select(eb=>eb.fn.countAll<string>().as("count"))
    .where("project_id","=",scope.projectId).where("environment","=",scope.environment)
    .where("action","=",action).where("ip_hash","=",key).where("created_at",">",new Date(now.getTime()-60000)).executeTakeFirstOrThrow();
  if(BigInt(count.count)>=BigInt(limit)) return false;
  await tx.db.insertInto("login_attempts").values({id:generateUuidV7(),project_id:scope.projectId,
    environment:scope.environment,action,ip_hash:key,created_at:now}).execute();
  return true;
}
async function load(tx:RepairTx,scope:RepairScope,digest:Buffer) {
  const row=await tx.db.selectFrom("checkout_tokens as t").innerJoin("checkout_sessions as s",j=>j
    .onRef("s.id","=","t.session_id").onRef("s.project_id","=","t.project_id").onRef("s.environment","=","t.environment"))
    .select(["s.id","s.customer_id","s.order_id","s.state","s.expires_at"])
    .where("t.project_id","=",scope.projectId).where("t.environment","=",scope.environment)
    .where("t.token_hash","=",digest).where("t.revoked_at","is",null)
    .where("t.expires_at",">",sql<Date>`clock_timestamp()`).executeTakeFirst();
  if(!row) return;
  const now=await tx.readClockTimestamp();
  const state=row.state==="open"?(row.expires_at<=now?"expired":"pending"):row.state;
  const status:StatusResult={state,pollAfterMs:state==="pending"?3000:null};
  const attempt=state==="pending"?await tx.db.selectFrom("provider_transactions").select("id")
    .where("project_id","=",scope.projectId).where("environment","=",scope.environment)
    .where("session_id","=",row.id).where("order_id","=",row.order_id).where("customer_id","=",row.customer_id)
    .where("state","in",["sending","usable","uncertain","review","superseded"])
    .orderBy("created_at","desc").orderBy("id","desc").limit(1).executeTakeFirst():undefined;
  const target:ObservationTarget|undefined=attempt?{...scope,attemptId:attempt.id,sessionId:row.id,
    customerId:row.customer_id,orderId:row.order_id}:undefined;
  return {status,target};
}

/** Scope-bound status reader. Rate keys use an independent host secret shared across instances;
 * never persist raw IPs or tokens. Limits are 60/IP and 20/valid capability per rolling minute.
 */
export function createStatusReader(db:RepairDb,input:RepairScope,options:{
  rateKey:Buffer;pullVerifyOnStatus:boolean;
  observe(target:ObservationTarget,deadline:number,signal:AbortSignal):Promise<unknown>;
}) {
  const scope={...input};
  if(options.rateKey.length<32) throw new RooqxError("VALIDATION_ERROR");
  const key=Buffer.from(options.rateKey);
  const hash=(kind:string,value:Buffer|string)=>createHmac("sha256",key).update(JSON.stringify([scope.projectId,scope.environment,kind])).update(value).digest();
  return async(token:string,ip:string,signal:AbortSignal):Promise<StatusResult|{state:"denied"|"limited"}>=>{
    const version=isIP(ip);
    if(!version || ip.includes("%")) throw new RooqxError("VALIDATION_ERROR");
    const address=version===6?new URL("http://["+ip+"]/").hostname:ip;
    if(!await committed(db,tx=>admit(tx,scope,"status.ip",hash("ip",address),60))) return {state:"limited"};
    const digest=checkoutCapabilityDigest(token);
    if(!digest) return {state:"denied"};
    const valid=await committed(db,tx=>load(tx,scope,digest));
    if(!valid) return {state:"denied"};
    if(!await committed(db,tx=>admit(tx,scope,"status.token",hash("token",digest),20))) return {state:"limited"};
    const local=await committed(db,tx=>load(tx,scope,digest));
    if(!local) return {state:"denied"};
    if(options.pullVerifyOnStatus && local.target && !signal.aborted) {
      try {await options.observe(local.target,Date.now()+15000,signal);} catch { /* Unavailable is not failed payment. */ }
      return (await committed(db,tx=>load(tx,scope,digest)))?.status??{state:"denied"};
    }
    return local.status;
  };
}
