import { sql } from "kysely";
import type { AdminPage } from "../../types";
import type { AdminScope,AdminTx } from "./sessions";
import { columns } from "./sessions";
import { balance } from "../../domain/credits/ledger";
import { RooqxError } from "../../foundation/errors";

export const missing=():never=>{throw new RooqxError("VALIDATION_ERROR");};
export async function customer(t:AdminTx,s:AdminScope,id:string){
  const row=await t.db.selectFrom("customers").select("id").where(eb=>eb.and(columns(s))).where("id","=",id).executeTakeFirst();
  if(!row)return missing();
  return {...s,customerId:id};
}
type PageQuery={cursor?:string|undefined;limit?:number|undefined;id?:string|undefined;customerId?:string|undefined};
function page<T extends {id:string}>(rows:T[],limit:number):AdminPage<T>{
  return {items:rows.slice(0,limit),nextCursor:rows.length>limit?rows[limit-1]!.id:null};
}
const cursor=(v:PageQuery)=>v.cursor??"00000000-0000-0000-0000-000000000000";
const size=(v:PageQuery)=>v.limit??25;
/** Minimal field allowlists. Never select raw contact, external ref, capture ID,
 * provider secrets, event facts, capability, envelope or idempotency response. */
export async function customers(t:AdminTx,s:AdminScope,v:PageQuery){
  let q=t.db.selectFrom("customers").select(["id","created_at","scrubbed_at"]).where(eb=>eb.and(columns(s))).where("id",">",cursor(v));
  if(v.id)q=q.where("id","=",v.id);
  return page((await q.orderBy("id").limit(size(v)+1).execute()).map(r=>({id:r.id,createdAt:r.created_at,scrubbed:r.scrubbed_at!==null})),size(v));
}
export async function payments(t:AdminTx,s:AdminScope,v:PageQuery){
  let q=t.db.selectFrom("payments").select(["id","customer_id","amount_minor","currency","status","refund_status","dispute_status","created_at","captured_at"])
    .where(eb=>eb.and(columns(s))).where("id",">",cursor(v));
  if(v.id)q=q.where("id","=",v.id);if(v.customerId)q=q.where("customer_id","=",v.customerId);
  return page((await q.orderBy("id").limit(size(v)+1).execute()).map(r=>({id:r.id,customerId:r.customer_id,amountMinor:r.amount_minor,currency:r.currency,
    status:r.status,refundStatus:r.refund_status,disputeStatus:r.dispute_status,createdAt:r.created_at,capturedAt:r.captured_at})),size(v));
}
export async function subscriptions(t:AdminTx,s:AdminScope,v:PageQuery){
  let q=t.db.selectFrom("subscriptions").select(["id","customer_id","state","trial_end","paid_through","cancel_at","auto_renew","revoked_at"])
    .where(eb=>eb.and(columns(s))).where("id",">",cursor(v));
  if(v.id)q=q.where("id","=",v.id);if(v.customerId)q=q.where("customer_id","=",v.customerId);
  return page((await q.orderBy("id").limit(size(v)+1).execute()).map(r=>({id:r.id,customerId:r.customer_id,state:r.state,
    trialEnd:r.trial_end,paidThrough:r.paid_through,cancelAt:r.cancel_at,autoRenew:r.auto_renew,revokedAt:r.revoked_at})),size(v));
}
export async function balances(t:AdminTx,s:AdminScope,id:string){
  const b=await balance(t,await customer(t,s,id));
  return {available:b.available.toString(),expired:b.expired.toString(),held:b.held.toString()};
}
// Event codes are fixed display categories. Do not echo an arbitrary stored
// event kind or source from a provider envelope into admin output.
const eventKinds=new Set(["capture","payment_captured","payment_succeeded","payment_failed","refund_reserved","refund_succeeded","refund_failed","refund_reversed",
  "trial_started","trial_extended","trial_conversion_vetoed","subscription_revoked_immediately","subscription_scheduled_stop","subscription_renewed",
  "case_resolution","credit_hold","credit_release","billing_observed"]);
function event<T extends {id:string;kind:string;observed_at:Date}>(r:T){return {id:r.id,kind:eventKinds.has(r.kind)?r.kind:"other",observedAt:r.observed_at};}
export async function timeline(t:AdminTx,s:AdminScope,v:PageQuery&{customerId:string;resourceId:string;kind:"payment"|"subscription"}){
  const owner=await customer(t,s,v.customerId);
  if(v.kind==="payment"){
    if(!await t.db.selectFrom("payments").select("id").where(eb=>eb.and({...columns(s),customer_id:owner.customerId})).where("id","=",v.resourceId).executeTakeFirst())return missing();
    return page((await t.db.selectFrom("payment_events").select(["id","kind","observed_at"]).where(eb=>eb.and({...columns(s),customer_id:owner.customerId}))
      .where("payment_id","=",v.resourceId).where("id",">",cursor(v)).orderBy("id").limit(size(v)+1).execute()).map(event),size(v));
  }
  if(!await t.db.selectFrom("subscriptions").select("id").where(eb=>eb.and({...columns(s),customer_id:owner.customerId})).where("id","=",v.resourceId).executeTakeFirst())return missing();
  return page((await t.db.selectFrom("subscription_events").select(["id","kind","observed_at"]).where(eb=>eb.and({...columns(s),customer_id:owner.customerId}))
    .where("subscription_id","=",v.resourceId).where("id",">",cursor(v)).orderBy("id").limit(size(v)+1).execute()).map(event),size(v));
}
/** Bound operational scans; "capped" means at least 1000, never a precise total. */
export async function backlog(t:AdminTx,s:AdminScope){
  const now=await t.readClockTimestamp();
  const r=await sql<{kind:string;n:number}>`SELECT 'inbox' kind,count(*)::int n FROM
      (SELECT id FROM webhook_events WHERE project_id=${s.projectId}::uuid AND environment=${s.environment} AND state IN ('pending','claimed','failed','review') LIMIT 1000) x
    UNION ALL SELECT 'hooks',count(*)::int FROM
      (SELECT id FROM hook_deliveries WHERE project_id=${s.projectId}::uuid AND environment=${s.environment} AND state IN ('pending','claimed','failed','dead_letter') LIMIT 1000) x
    UNION ALL SELECT 'refunds',count(*)::int FROM
      (SELECT id FROM refunds WHERE project_id=${s.projectId}::uuid AND environment=${s.environment} AND status IN ('pending','sending','processing','uncertain','needs_attention') LIMIT 1000) x
    UNION ALL SELECT 'checkout_attempts',count(*)::int FROM
      (SELECT id FROM provider_transactions WHERE project_id=${s.projectId}::uuid AND environment=${s.environment} AND state IN ('sending','usable','uncertain','review') LIMIT 1000) x
    UNION ALL SELECT 'payments',count(*)::int FROM
      (SELECT id FROM payments WHERE project_id=${s.projectId}::uuid AND environment=${s.environment} AND status IN ('pending','processing','uncertain','quarantined') LIMIT 1000) x
    UNION ALL SELECT 'subscriptions',count(*)::int FROM
      (SELECT id FROM subscriptions WHERE project_id=${s.projectId}::uuid AND environment=${s.environment} AND next_reconcile_at<=${now} LIMIT 1000) x
    UNION ALL SELECT 'cases',count(*)::int FROM
      (SELECT id FROM adjustment_cases WHERE project_id=${s.projectId}::uuid AND environment=${s.environment} AND resolution IS NULL LIMIT 1000) x`.execute(t.db);
  return r.rows.map(x=>({kind:x.kind,count:x.n,capped:x.n===1000}));
}
export async function health(t:AdminTx,s:AdminScope){
  const last=await t.db.selectFrom("job_leases").select(["last_success_at"]).where(eb=>eb.and(columns(s))).where("last_success_at","is not",null)
    .orderBy("last_success_at","desc").limit(1).executeTakeFirst();
  return {ready:true,lastSuccessfulJobAt:last?.last_success_at??null};
}
export async function credentials(t:AdminTx,s:AdminScope,v:PageQuery&{accountId?:string|undefined}){
  let q=t.db.selectFrom("credential_versions as v").innerJoin("merchant_provider_accounts as a",j=>j.onRef("v.project_id","=","a.project_id")
    .onRef("v.environment","=","a.environment").onRef("v.account_id","=","a.id"))
    .select(["v.id","v.account_id","a.provider","v.purpose","v.source","v.version","v.activated_at","v.valid_until","v.revoked_at","a.disabled_at"])
    .where("v.project_id","=",s.projectId).where("v.environment","=",s.environment).where("v.id",">",cursor(v));
  if(v.accountId)q=q.where("v.account_id","=",v.accountId);
  return page((await q.orderBy("v.id").limit(size(v)+1).execute()).map(r=>({id:r.id,accountId:r.account_id,provider:r.provider,
    purpose:["api","signing"].includes(r.purpose)?r.purpose:"other",source:r.source,version:r.version,
    activatedAt:r.activated_at,validUntil:r.valid_until,revokedAt:r.revoked_at,disabled:r.disabled_at!==null,hint:"••••"})),size(v));
}
