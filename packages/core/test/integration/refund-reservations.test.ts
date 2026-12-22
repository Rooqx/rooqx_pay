import { API_VERSION } from "../../src/infra/providers/paystack/manifest";
import { rememberRoute } from "../../src/domain/payments/route";
import { Pool } from "pg";
import { once } from "node:events";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { parseConfig } from "../../src/foundation/config";
import { RooqxError } from "../../src/foundation/errors";
import { createDatabaseClientFromConfig, type DatabaseClient, type PgPoolLike, type PgQueryConfig } from "../../src/infra/database/client";
import { runTransaction } from "../../src/infra/database/transaction";
import type { DatabaseSchema } from "../../src/infra/database/schema";
import { generateUuidV7 as id } from "../../src/infra/database/uuid";
import { reserveRefund, claimRefund, observeRefund, dispatchRefund, recordRefundReversal, type RefundTx, type RefundRequest } from "../../src/domain/refunds";
import { resolveCustomer, bindProviderCustomer } from "../../src/domain/customers";
import { approveRevision, createOrder, openCheckout } from "../../src/domain/checkout/orders";
import { claimCheckout } from "../../src/domain/checkout/attempts";
import { settleObservation } from "../../src/domain/settlement";
import { grant, spend } from "../../src/domain/credits/ledger";
import { install, provision, roles, insert } from "./initial-schema-fixtures";
import { startPostgres, type PostgresHarness } from "./postgres";

const schema = "refund_test";
let h: PostgresHarness;
let pool: Pool;
let db: DatabaseClient<DatabaseSchema>;
let projectId: string;
beforeAll(async () => {
  h = await startPostgres();
  await provision(h); await install(h, schema);
  projectId = (await h.client.query<{id:string}>(`select id from ${schema}.projects`)).rows[0]!.id;
  pool = new Pool({connectionString:h.databaseUrl,max:12,options:`-c role=${roles.runtime}`});
  expect((await pool.query("select current_user as role")).rows[0].role).toBe(roles.runtime);
  db = createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",database:pool,schema}));
});
afterAll(async () => { await db?.close(); await pool?.end(); await h?.stop(); });
async function transact<T>(work:(tx:RefundTx)=>Promise<T>):Promise<T> {
  const r = await runTransaction(db,work);
  if(r.status !== "committed") throw r.error;
  return r.value;
}
async function fixture(provider:"stripe"|"paystack"|"flutterwave" = "stripe", merchantRef="123", captureId=id(), terms:object={}, principal="100",existingCustomerId?:string,currency="USD",legacy=false):Promise<RefundRequest> {
  const customerId=existingCustomerId??id(), accountId=id(), orderId=id(), revisionId=id(), sessionId=id(), attemptId=id(), paymentId=id();
  const scope={project_id:projectId,environment:"test"};
  const owned={...scope,customer_id:customerId};
  const now=new Date();
  const merchant=provider==="paystack" || merchantRef.startsWith("acct_")?merchantRef:id();
  for(const [table,row] of [
    ["customers",{id:customerId,...scope,external_id:id()}],
    ["merchant_provider_accounts",{id:accountId,...scope,provider,merchant_ref:merchant,verified_at:now}],
    ["orders",{id:orderId,...owned,external_ref:id()}],
    ["order_revisions",{id:revisionId,...owned,order_id:orderId,revision:1,mode:"payment",amount_minor:principal,currency,terms:JSON.stringify(terms),terms_hash:"synthetic"}],
    ["checkout_sessions",{id:sessionId,...owned,order_id:orderId,revision_id:revisionId,state:"completed",expires_at:now}],
    ["provider_transactions",{id:attemptId,...owned,order_id:orderId,revision_id:revisionId,session_id:sessionId,account_id:accountId,reference:id(),request_hash:"synthetic",state:"succeeded"}],
    ["payments",{id:paymentId,...owned,order_id:orderId,revision_id:revisionId,account_id:accountId,attempt_id:attemptId,amount_minor:principal,currency,status:"succeeded",capture_id:captureId,captured_at:now,refund_status:"none",dispute_status:"none"}]
  ] as const) if(table!=="customers" || !existingCustomerId) await insert(h.client,schema,table,row);
  if(!legacy) await transact(async tx=>{
    const p=await tx.db.selectFrom("payments").selectAll().where("id","=",paymentId).executeTakeFirstOrThrow();
    await rememberRoute(tx,p,{provider,merchantRef:merchant},{region:provider==="stripe"?"US":"NG",method:"card",
      apiVersion:provider==="stripe"?"2025-03-31.basil":provider==="paystack"?API_VERSION:"v3"},now,"checkout");
  });
  return {projectId,environment:"test",customerId,paymentId,businessKey:id(),currency,actorRef:"synthetic-operator",destination:"synthetic-store"};
}
async function barrier(pid:number) {
  const limit=Date.now()+10000;
  while(Date.now()<limit) {
    const r=await h.client.query("select count(*) from pg_stat_activity where $1=any(pg_blocking_pids(pid))",[pid]);
    if(Number(r.rows[0].count)>0) return;
    await new Promise<void>(resolve=>setImmediate(resolve));
  }
  throw new Error("Refund lock barrier timed out");
}
async function rows(paymentId:string) {
  return (await h.client.query(`select id,amount_minor::text,status,provider_ref,last_error_code from ${schema}.refunds where payment_id=$1 order by id`,[paymentId])).rows;
}
test("T03 RED: two independent 60 requests behind an observed payment barrier reserve at most 100",async()=>{
  const f=await fixture();
  const blocker=await pool.connect();
  let pending:Promise<PromiseSettledResult<Awaited<ReturnType<typeof reserveRefund>>>[]>;
  try {
    await blocker.query("begin");
    await blocker.query(`select id from ${schema}.payments where id=$1 for update`,[f.paymentId]);
    const pid=(await blocker.query("select pg_backend_pid() as pid")).rows[0].pid;
    pending=Promise.allSettled([f,{...f,businessKey:id()}].map(r=>transact(tx=>reserveRefund(tx,{...r,amountMinor:60n}))));
    await barrier(pid);
  } finally { await blocker.query("rollback");blocker.release(); }
  const outcomes=await pending!;
  expect(outcomes.filter(r=>r.status==="fulfilled")).toHaveLength(1);
  expect(outcomes.filter(r=>r.status==="rejected")).toHaveLength(1);
  const actual=await rows(f.paymentId);
  expect(actual).toMatchObject([{amount_minor:"60",status:"pending"}]);
  console.info("T03 actual rows and total",JSON.stringify(actual.map(r=>({amountMinor:r.amount_minor,status:r.status}))),actual.reduce((n,r)=>n+BigInt(r.amount_minor),0n).toString());
});
test("same-key races and omitted intent replay recover one stable reservation after cache eviction",async()=>{
  const f=await fixture();
  const first=await transact(tx=>reserveRefund(tx,{...f,businessKey:"first",amountMinor:25n}));
  const a=await transact(tx=>claimRefund(tx,f,first.id));
  await transact(tx=>observeRefund(tx,f,first.id,{...a.lease!,factKey:id(),outcome:"succeeded",accountId:first.account_id,captureId:a.captureId,reference:first.provider_ref,amountMinor:25n,currency:"USD",actorRef:f.actorRef}));
  const held=await transact(tx=>reserveRefund(tx,{...f,businessKey:"reserved",amountMinor:20n}));
  const results=await Promise.all([1,2].map(()=>transact(tx=>reserveRefund(tx,f))));
  expect(results[0]!.id).toBe(results[1]!.id);
  expect(results[0]!.amount_minor).toBe("55");
  const released=await transact(tx=>claimRefund(tx,f,held.id));
  await transact(tx=>observeRefund(tx,f,held.id,{...released.lease!,factKey:id(),outcome:"failed",
    accountId:held.account_id,captureId:released.captureId,reference:held.provider_ref,amountMinor:20n,currency:"USD",actorRef:f.actorRef}));
  await pool.query(`update ${schema}.idempotency_keys set safe_response=null,cache_until=clock_timestamp()-interval '49 hours' where resource_id=$1`,[results[0]!.id]);
  expect(await transact(tx=>reserveRefund(tx,f))).toMatchObject({id:results[0]!.id,amount_minor:"55",provider_ref:results[0]!.provider_ref});
  await expect(transact(tx=>reserveRefund(tx,{...f,amountMinor:55n}))).rejects.toMatchObject({code:"IDEMPOTENCY_CONFLICT"});
  await expect(transact(tx=>reserveRefund(tx,{...f,reverseUnits:false}))).rejects.toMatchObject({code:"IDEMPOTENCY_CONFLICT"});
});
test("lost accepted reply, 61-second reclaim and stale rejection preserve capacity and forbid a second send",async()=>{
  const f=await fixture(),r=await transact(tx=>reserveRefund(tx,{...f,amountMinor:60n}));
  const send=await transact(tx=>claimRefund(tx,f,r.id));
  expect(send.kind).toBe("dispatch");
  await pool.query(`update ${schema}.refunds set lease_until=clock_timestamp()-interval '61 seconds' where id=$1`,[r.id]);
  const recover=await transact(tx=>claimRefund(tx,f,r.id));
  expect(recover.kind).toBe("reconcile");
  expect(recover.refund.provider_ref).toBe(r.provider_ref);
  const fact={...send.lease!,factKey:id(),outcome:"failed" as const,accountId:r.account_id,captureId:send.captureId,reference:r.provider_ref,amountMinor:60n,currency:"USD",actorRef:f.actorRef};
  expect(await transact(tx=>observeRefund(tx,f,r.id,fact))).toBe("stale");
  await expect(transact(tx=>reserveRefund(tx,{...f,businessKey:id(),amountMinor:60n}))).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  await transact(tx=>observeRefund(tx,f,r.id,{...fact,...recover.lease!,outcome:"succeeded",factKey:id()}));
  expect((await rows(f.paymentId))[0]).toMatchObject({status:"succeeded",amount_minor:"60"});
  expect((await transact(tx=>claimRefund(tx,f,r.id))).kind).toBe("terminal");
});
test("definitive rejection releases once; late success retains contradictory evidence and freezes further refunds",async()=>{
  const f=await fixture(),r=await transact(tx=>reserveRefund(tx,{...f,amountMinor:60n}));
  const send=await transact(tx=>claimRefund(tx,f,r.id));
  const fact={...send.lease!,factKey:id(),outcome:"failed" as const,accountId:r.account_id,captureId:send.captureId,reference:r.provider_ref,amountMinor:60n,currency:"USD",actorRef:f.actorRef};
  await transact(tx=>observeRefund(tx,f,r.id,fact));
  await transact(tx=>observeRefund(tx,f,r.id,fact));
  const replacement=await transact(tx=>reserveRefund(tx,{...f,businessKey:id()}));
  expect(replacement.amount_minor).toBe("100");
  await transact(tx=>observeRefund(tx,f,r.id,{...fact,factKey:id(),outcome:"succeeded"}));
  expect((await rows(f.paymentId)).find(x=>x.id===r.id).status).toBe("succeeded");
  await expect(transact(tx=>reserveRefund(tx,{...f,businessKey:id(),amountMinor:1n}))).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  const cases=await h.client.query(`select kind from ${schema}.adjustment_cases where payment_id=$1`,[f.paymentId]);
  expect(cases.rows.length).toBeGreaterThan(0);
});
test("known rollback leaves no reservation or identity; scope, currency, malformed and excess amounts fail closed",async()=>{
  const f=await fixture();
  await expect(transact(async tx=>{await reserveRefund(tx,f);throw new RooqxError("VALIDATION_ERROR");})).rejects.toThrow();
  expect(await rows(f.paymentId)).toHaveLength(0);
  for(const changes of [{environment:"live" as const},{customerId:id()},{projectId:id()},{currency:"NGN"},{amountMinor:0n},{amountMinor:-1n},{amountMinor:101n}])
    await expect(transact(tx=>reserveRefund(tx,{...f,...changes}))).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  expect((await transact(tx=>reserveRefund(tx,f))).amount_minor).toBe("100");
});
test("unknown authorized project returns typed validation before identity insert",async()=>{
  const f=await fixture();
  await expect(transact(tx=>reserveRefund(tx,{...f,projectId:id()}))).rejects.toMatchObject({code:"VALIDATION_ERROR"});
});

async function purchased(policy:boolean=true,principal=100n,units=100n,atCapture=false) {
  const scope={projectId,environment:"test" as const}, identity={externalId:id()};
  const customer=await transact(tx=>resolveCustomer(tx,scope,identity,{scope,identity}));
  const binding={...scope,accountId:id(),provider:"stripe" as const,merchantRef:id()};
  await insert(h.client,schema,"merchant_provider_accounts",{id:binding.accountId,project_id:projectId,environment:"test",
    provider:"stripe",merchant_ref:binding.merchantRef,verified_at:new Date()});
  await insert(h.client,schema,"credential_versions",{id:id(),project_id:projectId,environment:"test",account_id:binding.accountId,
    purpose:"api",version:1,source:"environment",activated_at:new Date()});
  const remoteId=id();
  await transact(tx=>bindProviderCustomer(tx,customer,binding,remoteId,{customer,binding,remoteId}));
  const orderId=await transact(tx=>createOrder(tx,customer,id())), order={...customer,orderId};
  const revisionId=await transact(tx=>approveRevision(tx,order,{mode:"credits",amountMinor:principal,currency:"USD",terms:{units:units.toString(),reverseUnits:policy}}));
  const sessionId=await transact(tx=>openCheckout(tx,order,revisionId,new Date(Date.now()+120000)));
  const route={method:"card" as const,region:"US",apiVersion:"2025-03-31.basil"};
  const start=await transact(tx=>claimCheckout(tx,{...order,sessionId,binding,credentialVersion:1,...(atCapture?{}:{route})}));
  if(start.kind!=="dispatch") throw Error("Expected purchase dispatch");
  const settled=await transact(tx=>settleObservation(tx,start.claim,{kind:"capture",captureId:"ch_"+id().replaceAll("-",""),capturedAt:new Date(),...(atCapture?{route}:{}),
    binding,customerId:customer.customerId,remoteCustomerId:remoteId,reference:start.reference,revisionId,mode:"credits",
    amountMinor:principal,currency:"USD",factKey:id(),source:"lookup",correlationId:id(),generation:start.claim.generation},
    {destination:"synthetic-store",assignee:"synthetic-reviewer"}));
  expect(settled.disposition).toBe("fulfilled");
  return {...customer,paymentId:settled.paymentId,businessKey:id(),currency:"USD",actorRef:"synthetic-operator",destination:"synthetic-store"} satisfies RefundRequest;
}
async function confirmation(f:RefundRequest,amountMinor:bigint,reverseUnits?:boolean) {
  const refund=await transact(tx=>reserveRefund(tx,{...f,businessKey:id(),amountMinor,...(reverseUnits===undefined?{}:{reverseUnits})}));
  const c=await transact(tx=>claimRefund(tx,f,refund.id));
  const evidence={...c.lease!,factKey:id(),outcome:"succeeded" as const,accountId:refund.account_id,captureId:c.captureId,
    reference:refund.provider_ref,amountMinor,currency:"USD",actorRef:f.actorRef};
  return {refund,evidence};
}
test("T06: real purchased lot, cumulative floor, opt-out, duplicate and zero-effect confirmations",async()=>{
  const f=await purchased(true,3n,100n);
  for(const expected of [33,66,100]) {
    const c=await confirmation(f,1n);
    await transact(tx=>observeRefund(tx,f,c.refund.id,c.evidence));
    await transact(tx=>observeRefund(tx,f,c.refund.id,c.evidence));
    const a=await h.client.query(`select sum(target_increment)::text as assessed from ${schema}.refund_assessments where payment_id=$1`,[f.paymentId]);
    expect(a.rows[0].assessed).toBe(String(expected));
  }
  const kept=await purchased(false);
  const c=await confirmation(kept,100n);
  expect(c.refund.reverse_units).toBe(false);
  await transact(tx=>observeRefund(tx,kept,c.refund.id,c.evidence));
  const a=await h.client.query(`select target_increment::text from ${schema}.refund_assessments where payment_id=$1`,[kept.paymentId]);
  expect(a.rows).toEqual([{target_increment:"0"}]);
  const entries=await h.client.query(`select count(*) from ${schema}.credit_ledger_entries where customer_id=$1`,[kept.customerId]);
  expect(entries.rows[0].count).toBe("1");
});
test.each(["spent","expired","zero"] as const)("T06 %s lot: no unrelated debit, negative balance or zero posting",async kind=>{
  const f=await purchased(true,100n,kind==="zero"?1n:100n);
  const unrelated=await transact(tx=>grant(tx,{...f,groupId:id(),reason:"synthetic"},7n));
  if(kind==="spent") await transact(tx=>spend(tx,{...f,groupId:id(),reason:"synthetic"},100n));
  if(kind==="expired") await h.client.query(`update ${schema}.credit_buckets set expires_at=clock_timestamp()-interval '1 second' where payment_id=$1`,[f.paymentId]);
  const c=await confirmation(f,50n);
  await transact(tx=>observeRefund(tx,f,c.refund.id,c.evidence));
  const a=(await h.client.query(`select target_increment::text,removed::text,spent::text,expired::text from ${schema}.refund_assessments where payment_id=$1`,[f.paymentId])).rows[0];
  expect(a).toEqual({target_increment:kind==="zero"?"0":"50",removed:"0",spent:kind==="spent"?"50":"0",expired:kind==="expired"?"50":"0"});
  const lot=(await h.client.query(`select remaining_units::text from ${schema}.credit_buckets where id=$1`,[unrelated])).rows[0];
  expect(lot.remaining_units).toBe("7");
  expect((await h.client.query(`select count(*) from ${schema}.credit_ledger_entries where customer_id=$1 and delta=0`,[f.customerId])).rows[0].count).toBe("0");
});
test("confirmation rollback is atomic across assessment, lot, projection, facts, audit and outbox",async()=>{
  const f=await purchased(),c=await confirmation(f,50n);
  const snapshot=async()=> (await h.client.query(`select
    (select jsonb_agg(r order by id) from ${schema}.refunds r where payment_id=$1) as refunds,
    (select jsonb_agg(b order by id) from ${schema}.credit_buckets b where payment_id=$1) as lots,
    (select count(*) from ${schema}.refund_assessments where payment_id=$1) as assessments,
    (select jsonb_agg(e order by sequence_no) from ${schema}.credit_ledger_entries e where customer_id=$3) as ledger,
    (select count(*) from ${schema}.payment_events where payment_id=$1) as facts,
    (select count(*) from ${schema}.audit_logs where resource_ref=$2) as audit,
    (select count(*) from ${schema}.hook_deliveries where envelope->>'refundId'=$2) as hooks,
    (select refund_status from ${schema}.payments where id=$1) as projection`,[f.paymentId,c.refund.id,f.customerId])).rows;
  const before=await snapshot();
  await expect(transact(async tx=>{await observeRefund(tx,f,c.refund.id,c.evidence);throw new RooqxError("VALIDATION_ERROR");})).rejects.toThrow();
  expect(await snapshot()).toEqual(before);
  await transact(tx=>observeRefund(tx,f,c.refund.id,c.evidence));
  expect(await snapshot()).not.toEqual(before);
});
test("actual PostgreSQL commit with lost reply recovers original reservation without a fresh send",async()=>{
  const f=await fixture();
  const faultPool:PgPoolLike={query:()=>{throw Error("pinned connection only");},async connect(){
    const client=await pool.connect();
    return {async query<Row>(config:PgQueryConfig){
      const q=await client.query({text:config.text,values:[...(config.values??[])],...(config.types===undefined?{}:{types:config.types})});
      if(config.text==="COMMIT") throw Object.assign(Error("synthetic lost commit reply"),{code:"ECONNRESET"});
      return {command:q.command,rows:q.rows as Row[],rowCount:q.rowCount};
    },release:error=>client.release(error)};
  }};
  const fault=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",database:faultPool,schema}));
  try {expect((await runTransaction(fault,tx=>reserveRefund(tx,f))).status).toBe("outcome_unknown");}
  finally {await fault.close();}
  const replay=await transact(tx=>reserveRefund(tx,f));
  expect(replay.amount_minor).toBe("100");
  expect(await rows(f.paymentId)).toHaveLength(1);
  const sendingFault=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",database:faultPool,schema}));
  try {expect((await runTransaction(sendingFault,tx=>claimRefund(tx,f,replay.id))).status).toBe("outcome_unknown");}
  finally {await sendingFault.close();}
  expect((await transact(tx=>claimRefund(tx,f,replay.id))).kind).toBe("busy");
  await pool.query(`update ${schema}.refunds set lease_until=clock_timestamp()-interval '61 seconds' where id=$1`,[replay.id]);
  expect((await transact(tx=>claimRefund(tx,f,replay.id))).kind).toBe("reconcile");
});
test("lease expiry during an observed lot-lock wait rolls back confirmation and all related effects",async()=>{
  const f=await purchased(),c=await confirmation(f,50n);
  await pool.query(`update ${schema}.refunds set lease_until=clock_timestamp()+interval '2 seconds' where id=$1`,[c.refund.id]);
  const blocker=await pool.connect();
  let waiting:Promise<unknown>;
  try {
    await blocker.query("begin");
    await blocker.query(`select id from ${schema}.credit_buckets where payment_id=$1 for update`,[f.paymentId]);
    const pid=(await blocker.query("select pg_backend_pid() as pid")).rows[0].pid;
    waiting=transact(tx=>observeRefund(tx,f,c.refund.id,c.evidence));
    // Attach the rejection handler before releasing the barrier to avoid an unhandled rejection.
    const asserted=expect(waiting).rejects.toMatchObject({code:"IDEMPOTENCY_IN_PROGRESS"});
    await barrier(pid);
    const limit=Date.now()+10000;
    while(!(await h.client.query(`select clock_timestamp()>=lease_until as expired from ${schema}.refunds where id=$1`,[c.refund.id])).rows[0].expired) {
      if(Date.now()>limit) throw Error("Lease boundary was not reached");
      await new Promise<void>(resolve=>setImmediate(resolve));
    }
    await blocker.query("rollback");
    await asserted;
  } finally {await blocker.query("rollback");blocker.release();}
  expect((await rows(f.paymentId))[0].status).toBe("sending");
  expect((await h.client.query(`select count(*) from ${schema}.refund_assessments where payment_id=$1`,[f.paymentId])).rows[0].count).toBe("0");
});

test("T03: earlier reservation confirms while a new writer waits; confirmation is counted once",async()=>{
  const f=await fixture(),c=await confirmation(f,60n);
  const blocker=await pool.connect();
  let confirming:Promise<unknown>,reserving:Promise<Awaited<ReturnType<typeof reserveRefund>>>;
  try {
    await blocker.query("begin");
    await blocker.query(`select id from ${schema}.payments where id=$1 for update`,[f.paymentId]);
    const pid=(await blocker.query("select pg_backend_pid() as pid")).rows[0].pid;
    confirming=transact(tx=>observeRefund(tx,f,c.refund.id,c.evidence));
    await barrier(pid);
    reserving=transact(tx=>reserveRefund(tx,{...f,businessKey:id()}));
  } finally {await blocker.query("rollback");blocker.release();}
  await confirming!;
  expect((await reserving!).amount_minor).toBe("40");
  const actual=await rows(f.paymentId);
  expect(actual.map(r=>[r.amount_minor,r.status])).toEqual([["60","succeeded"],["40","pending"]]);
  expect(actual.reduce((n,r)=>n+BigInt(r.amount_minor),0n)).toBe(100n);
  console.info("T03 confirmed plus reserved",JSON.stringify(actual.map(r=>({amountMinor:r.amount_minor,status:r.status}))),"100");
});
test("wrong merchant/charge evidence is retained, freezes automation and cannot release capacity",async()=>{
  const f=await fixture(),c=await confirmation(f,60n);
  const wrong={...c.evidence,accountId:id(),captureId:"wrong-charge",outcome:"failed" as const};
  expect(await transact(tx=>observeRefund(tx,f,c.refund.id,wrong))).toBe("review");
  expect((await rows(f.paymentId))[0].status).toBe("needs_attention");
  await expect(transact(tx=>reserveRefund(tx,{...f,businessKey:id(),amountMinor:1n}))).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  const actual=(await h.client.query(`select facts->>'accountId' as observed from ${schema}.payment_events where refund_id=$1 and kind='refund_observed'`,[c.refund.id])).rows;
  expect(actual).toEqual([{observed:wrong.accountId}]);
  const original=(await h.client.query(`select status,dispute_status from ${schema}.payments where id=$1`,[f.paymentId])).rows[0];
  expect(original.status).toBe("succeeded");
});
test("seed 15015: real reordered transitions agree with a serial model of held and consumed principal",async()=>{
  let seed=15015;
  const random=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed;};
  for(let run=0;run<5;run++) {
    const f=await fixture(),c=await confirmation(f,60n);
    let success=false,failure=false;
    for(let step=0;step<10;step++) {
      const outcome=(["processing","uncertain","needs_attention","failed","succeeded"] as const)[random()%5]!;
      success ||= outcome==="succeeded";failure ||= outcome==="failed";
      const evidence={...c.evidence,outcome,factKey:id()};
      await transact(tx=>observeRefund(tx,f,c.refund.id,evidence));
      await transact(tx=>observeRefund(tx,f,c.refund.id,evidence));
      const actual=(await rows(f.paymentId))[0];
      const consumed=actual.status==="succeeded"?BigInt(actual.amount_minor):0n;
      const held=["pending","sending","processing","uncertain","needs_attention"].includes(actual.status)?BigInt(actual.amount_minor):0n;
      expect({consumed,held}).toEqual(success?{consumed:60n,held:0n}:failure?{consumed:0n,held:0n}:{consumed:0n,held:60n});
      expect(consumed+held).toBeLessThanOrEqual(100n);
    }
  }
});
test("a merchant disabled after reservation receives no initial dispatch permission",async()=>{
  const f=await fixture(),r=await transact(tx=>reserveRefund(tx,f));
  await h.client.query(`update ${schema}.merchant_provider_accounts set disabled_at=clock_timestamp() where id=$1`,[r.account_id]);
  expect((await transact(tx=>claimRefund(tx,f,r.id))).kind).toBe("reconcile");
  expect((await rows(f.paymentId))[0].status).toBe("pending");
});

async function correctionSnapshot(f:RefundRequest) {
  return (await h.client.query(`select
    (select jsonb_agg(r order by id) from ${schema}.refunds r where payment_id=$1) refunds,
    (select jsonb_agg(p order by id) from ${schema}.payments p where id=$1) payments,
    (select jsonb_agg(e order by id) from ${schema}.payment_events e where payment_id=$1) events,
    (select jsonb_agg(c order by id) from ${schema}.adjustment_cases c where payment_id=$1) cases,
    (select jsonb_agg(a order by id) from ${schema}.refund_assessments a where payment_id=$1) assessments,
    (select jsonb_agg(b order by id) from ${schema}.credit_buckets b where customer_id=$2) lots,
    (select jsonb_agg(l order by id) from ${schema}.credit_ledger_entries l where customer_id=$2) ledger,
    (select jsonb_agg(a order by id) from ${schema}.audit_logs a where resource_ref in
      (select id::text from ${schema}.refunds where payment_id=$1)) audit,
    (select jsonb_agg(d order by id) from ${schema}.hook_deliveries d where envelope->>'paymentId'=$1::text) hooks`,[f.paymentId,f.customerId])).rows[0];
}
async function refundAssessments(paymentId:string) {
  return (await h.client.query(`select refund_id,target_increment::text,removed::text from ${schema}.refund_assessments where payment_id=$1 order by refund_id`,[paymentId])).rows;
}
async function successHooks(refundId:string) {
  return (await h.client.query(`select count(*) from ${schema}.hook_deliveries where event_key=$1`,[`refund:${refundId}:onRefundSucceeded`])).rows[0].count;
}

test("C1: a fresh contradiction after case closure creates one new freeze without rewriting history",async()=>{
  const f=await fixture(),c=await confirmation(f,40n);
  const pending=await transact(tx=>reserveRefund(tx,{...f,businessKey:id(),amountMinor:20n}));
  await transact(tx=>observeRefund(tx,f,c.refund.id,c.evidence));
  await transact(tx=>observeRefund(tx,f,c.refund.id,{...c.evidence,factKey:id(),currency:"EUR"}));
  await h.client.query(`update ${schema}.adjustment_cases set state='closed',resolution='verified original' where payment_id=$1`,[f.paymentId]);
  const closed=(await h.client.query(`select * from ${schema}.adjustment_cases where payment_id=$1`,[f.paymentId])).rows;
  const failure={...c.evidence,factKey:id(),outcome:"failed" as const};
  expect(await transact(tx=>observeRefund(tx,f,c.refund.id,failure))).toBe("review");
  const cases=(await h.client.query(`select * from ${schema}.adjustment_cases where payment_id=$1 order by id`,[f.paymentId])).rows;
  expect(cases.filter(c=>c.resolution===null)).toHaveLength(1);
  expect(cases.filter(c=>c.resolution!==null)).toEqual(closed);
  expect(cases.find(c=>c.resolution===null)).toMatchObject({state:"open",assigned_to:"refund-review"});
  const before=await correctionSnapshot(f);
  await transact(tx=>observeRefund(tx,f,c.refund.id,failure));
  expect(await correctionSnapshot(f)).toEqual(before);
  await transact(tx=>observeRefund(tx,f,c.refund.id,{...failure,factKey:id()}));
  expect((await h.client.query(`select count(*) from ${schema}.adjustment_cases where payment_id=$1 and resolution is null`,[f.paymentId])).rows[0].count).toBe("1");
  await expect(transact(tx=>reserveRefund(tx,{...f,businessKey:id(),amountMinor:1n}))).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  const claim=await transact(tx=>claimRefund(tx,f,pending.id));
  expect(claim).toMatchObject({kind:"reconcile",refund:{status:"pending",sent_at:null}});
});

test.each(["stale suffix","reserved","same key"] as const)("C2: %s cannot shadow an active confirmation or its credit effects",async variant=>{
  const f=await purchased(),c=await confirmation(f,60n);
  let lease=c.evidence;
  if(variant!=="reserved") {
    await pool.query(`update ${schema}.refunds set lease_until=clock_timestamp()-interval '61 seconds' where id=$1`,[c.refund.id]);
    const recovered=await transact(tx=>claimRefund(tx,f,c.refund.id));
    expect(await transact(tx=>observeRefund(tx,f,c.refund.id,{...c.evidence,factKey:"evt"}))).toBe("stale");
    lease={...c.evidence,...recovered.lease!};
  }
  const factKey=variant==="reserved"?"reserved":variant==="same key"?"evt":`evt:stale:${c.evidence.generation}`;
  const active={...lease,factKey};
  expect(await transact(tx=>observeRefund(tx,f,c.refund.id,active))).toBe("applied");
  expect((await rows(f.paymentId))[0].status).toBe("succeeded");
  expect(await refundAssessments(f.paymentId)).toEqual([{refund_id:c.refund.id,target_increment:"60",removed:"60"}]);
  expect(await successHooks(c.refund.id)).toBe("1");
  const before=await correctionSnapshot(f);
  expect(await transact(tx=>observeRefund(tx,f,c.refund.id,active))).toBe("replayed");
  expect(await correctionSnapshot(f)).toEqual(before);
  // Active fact identity survives lease generations; an identical verified fact remains a duplicate.
  await pool.query(`update ${schema}.refunds set lease_until=clock_timestamp()-interval '61 seconds' where id=$1`,[c.refund.id]);
  const successor=await transact(tx=>claimRefund(tx,f,c.refund.id));
  const afterClaim=await correctionSnapshot(f);
  expect(await transact(tx=>observeRefund(tx,f,c.refund.id,{...active,...successor.lease!}))).toBe("replayed");
  expect(await correctionSnapshot(f)).toEqual(afterClaim);
});

test.each([true,false])("C3: safe cash success records credit election %s despite another reservation's review",async reverseUnits=>{
  const f=await purchased(),a=await confirmation(f,40n),b=await confirmation(f,60n,reverseUnits);
  const unrelated=await transact(tx=>grant(tx,{...f,groupId:id(),reason:"synthetic"},7n));
  await transact(tx=>observeRefund(tx,f,a.refund.id,{...a.evidence,currency:"EUR"}));
  expect(await transact(tx=>observeRefund(tx,f,b.refund.id,b.evidence))).toBe("applied");
  expect(await refundAssessments(f.paymentId)).toEqual([{refund_id:b.refund.id,target_increment:reverseUnits?"60":"0",removed:reverseUnits?"60":"0"}]);
  expect(await successHooks(b.refund.id)).toBe("1");
  await h.client.query(`update ${schema}.adjustment_cases set state='closed',resolution='wrong currency ignored' where payment_id=$1`,[f.paymentId]);
  const before=await correctionSnapshot(f);
  await transact(tx=>observeRefund(tx,f,b.refund.id,b.evidence));
  expect(await correctionSnapshot(f)).toEqual(before);
  await transact(tx=>observeRefund(tx,f,b.refund.id,{...b.evidence,factKey:id()}));
  expect(await refundAssessments(f.paymentId)).toHaveLength(1);
  expect((await h.client.query(`select remaining_units::text from ${schema}.credit_buckets where payment_id=$1`,[f.paymentId])).rows[0].remaining_units).toBe(reverseUnits?"40":"100");
  expect((await h.client.query(`select remaining_units::text from ${schema}.credit_buckets where id=$1`,[unrelated])).rows[0].remaining_units).toBe("7");
  if(reverseUnits) expect(await transact(tx=>spend(tx,{...f,groupId:id(),reason:"synthetic"},100n))).toMatchObject({status:"insufficient"});
});

test("C3: safe confirmations behind unrelated review retain cumulative 33/33/34 rounding",async()=>{
  const f=await purchased(true,3n,100n),a=await confirmation(f,1n),b=await confirmation(f,1n),c=await confirmation(f,1n);
  await transact(tx=>observeRefund(tx,f,a.refund.id,{...a.evidence,currency:"EUR"}));
  for(const item of [b,c,a]) await transact(tx=>observeRefund(tx,f,item.refund.id,{...item.evidence,factKey:id()}));
  expect((await refundAssessments(f.paymentId)).map(a=>a.target_increment).sort()).toEqual(["33","33","34"]);
  expect((await h.client.query(`select remaining_units::text from ${schema}.credit_buckets where payment_id=$1`,[f.paymentId])).rows[0].remaining_units).toBe("0");
});

test("C3: already-confirmed cash with no assessment is assessed once on safe fresh verification",async()=>{
  const f=await purchased(),c=await confirmation(f,60n);
  await h.client.query(`update ${schema}.refunds set status='succeeded' where id=$1`,[c.refund.id]);
  await transact(tx=>observeRefund(tx,f,c.refund.id,c.evidence));
  expect(await refundAssessments(f.paymentId)).toEqual([{refund_id:c.refund.id,target_increment:"60",removed:"60"}]);
  await transact(tx=>observeRefund(tx,f,c.refund.id,{...c.evidence,factKey:id()}));
  expect(await refundAssessments(f.paymentId)).toHaveLength(1);
  expect(await successHooks(c.refund.id)).toBe("1");
});

test("C3: unsafe credit assessment persists an assigned disposition without ordinary completion",async()=>{
  const f=await purchased(),a=await confirmation(f,40n),b=await confirmation(f,60n);
  await transact(tx=>observeRefund(tx,f,a.refund.id,a.evidence));
  await h.client.query(`update ${schema}.refunds set status='reversed' where id=$1`,[a.refund.id]);
  expect(await transact(tx=>observeRefund(tx,f,b.refund.id,b.evidence))).toBe("review");
  expect((await rows(f.paymentId)).find(r=>r.id===b.refund.id).status).toBe("succeeded");
  expect(await successHooks(b.refund.id)).toBe("0");
  const pending=(await h.client.query(`select * from ${schema}.adjustment_cases where payment_id=$1 and kind='refund_credit_pending'`,[f.paymentId])).rows;
  expect(pending).toHaveLength(1);
  expect(pending[0]).toMatchObject({state:"open",resolution:null,assigned_to:"refund-credit-review"});
  expect(pending[0].case_ref).toContain(b.refund.id);
  expect((await refundAssessments(f.paymentId)).map(r=>r.refund_id)).toEqual([a.refund.id]);
  await h.client.query(`update ${schema}.adjustment_cases set state='closed',resolution='cash reviewed' where payment_id=$1 and kind<>'refund_credit_pending'`,[f.paymentId]);
  const before=await correctionSnapshot(f);
  await transact(tx=>observeRefund(tx,f,b.refund.id,b.evidence));
  expect(await correctionSnapshot(f)).toEqual(before);
  await transact(tx=>observeRefund(tx,f,b.refund.id,{...b.evidence,factKey:id()}));
  expect((await h.client.query(`select count(*) from ${schema}.adjustment_cases where payment_id=$1 and kind='refund_credit_pending' and resolution is null`,[f.paymentId])).rows[0].count).toBe("1");
  await h.client.query(`update ${schema}.adjustment_cases set state='closed',resolution='manual closure without assessment' where payment_id=$1 and kind='refund_credit_pending'`,[f.paymentId]);
  expect(await transact(tx=>observeRefund(tx,f,b.refund.id,{...b.evidence,factKey:id()}))).toBe("review");
  const renewed=(await h.client.query(`select resolution from ${schema}.adjustment_cases where payment_id=$1 and kind='refund_credit_pending' order by id`,[f.paymentId])).rows;
  expect(renewed).toEqual([{resolution:"manual closure without assessment"},{resolution:null}]);
  expect(await successHooks(b.refund.id)).toBe("0");
  expect((await refundAssessments(f.paymentId)).map(r=>r.refund_id)).toEqual([a.refund.id]);
});

test.each(["reversed","over capacity","exact capacity"] as const)("C4: first dispatch rechecks %s history under the payment lock",async history=>{
  const f=await fixture(),a=await confirmation(f,40n);
  const b=await transact(tx=>reserveRefund(tx,{...f,businessKey:id(),amountMinor:60n}));
  await transact(tx=>observeRefund(tx,f,a.refund.id,a.evidence));
  if(history==="reversed") await h.client.query(`update ${schema}.refunds set status='reversed' where id=$1`,[a.refund.id]);
  if(history==="over capacity") await insert(h.client,schema,"refunds",{id:id(),project_id:f.projectId,environment:f.environment,
    customer_id:f.customerId,payment_id:f.paymentId,account_id:a.refund.account_id,amount_minor:"1",currency:"USD",
    business_key:id(),provider_ref:id(),status:"succeeded",reverse_units:false});
  const claim=await transact(tx=>claimRefund(tx,f,b.id));
  if(history==="exact capacity") expect(claim).toMatchObject({kind:"dispatch",refund:{status:"sending"}});
  else expect(claim).toMatchObject({kind:"reconcile",refund:{status:"pending",sent_at:null}});
  expect(claim.lease).toBeDefined();
});

test("C5: an identical conflict replay changes no facts, cases, timestamps, audit, hooks or money",async()=>{
  const f=await fixture(),c=await confirmation(f,30n);
  await transact(tx=>observeRefund(tx,f,c.refund.id,c.evidence));
  const conflict={...c.evidence,currency:"EUR"};
  expect(await transact(tx=>observeRefund(tx,f,c.refund.id,conflict))).toBe("review");
  const first=await correctionSnapshot(f);
  await transact(tx=>observeRefund(tx,f,c.refund.id,conflict));
  expect(await correctionSnapshot(f)).toEqual(first);
  const unmatched=(await h.client.query(`select count(*) from ${schema}.audit_logs a where resource_ref=$1 and action='refund.observe' and not exists
    (select 1 from ${schema}.payment_events e where e.id=a.correlation_id and e.refund_id=$1::uuid)`,[c.refund.id])).rows[0].count;
  expect(unmatched).toBe("0");
  await transact(tx=>observeRefund(tx,f,c.refund.id,{...conflict,currency:"GBP"}));
  const distinct=await correctionSnapshot(f);
  expect(distinct.events).toHaveLength(first.events.length+1);
  expect(distinct.audit).toHaveLength(first.audit.length+1);
  await transact(tx=>observeRefund(tx,f,c.refund.id,{...conflict,currency:"GBP"}));
  expect(await correctionSnapshot(f)).toEqual(distinct);
});

test.each(["safe","pending review"] as const)("C3: %s credit disposition rolls back atomically with cash, audit and delivery",async disposition=>{
  const f=await purchased(),a=await confirmation(f,40n),b=await confirmation(f,60n);
  if(disposition==="safe") await transact(tx=>observeRefund(tx,f,a.refund.id,{...a.evidence,currency:"EUR"}));
  else {
    await transact(tx=>observeRefund(tx,f,a.refund.id,a.evidence));
    await h.client.query(`update ${schema}.refunds set status='reversed' where id=$1`,[a.refund.id]);
  }
  const before=await correctionSnapshot(f);
  await expect(transact(async tx=>{
    await observeRefund(tx,f,b.refund.id,b.evidence);
    throw new RooqxError("VALIDATION_ERROR");
  })).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  expect(await correctionSnapshot(f)).toEqual(before);
  await transact(tx=>observeRefund(tx,f,b.refund.id,b.evidence));
  expect(await correctionSnapshot(f)).not.toEqual(before);
});

test("C5: independent simultaneous conflict retries persist one event with one matching audit",async()=>{
  const f=await fixture(),c=await confirmation(f,30n);
  await transact(tx=>observeRefund(tx,f,c.refund.id,c.evidence));
  const before=await correctionSnapshot(f),conflict={...c.evidence,currency:"EUR"};
  const blocker=await pool.connect();
  let pending:Promise<unknown[]>;
  try {
    await blocker.query("begin");
    await blocker.query(`select id from ${schema}.payments where id=$1 for update`,[f.paymentId]);
    const pid=(await blocker.query("select pg_backend_pid() as pid")).rows[0].pid;
    pending=Promise.all([1,2].map(()=>transact(tx=>observeRefund(tx,f,c.refund.id,conflict))));
    await barrier(pid);
  } finally {await blocker.query("rollback");blocker.release();}
  expect((await pending!).sort()).toEqual(["replayed","review"]);
  const after=await correctionSnapshot(f);
  expect(after.events).toHaveLength(before.events.length+1);
  expect(after.audit).toHaveLength(before.audit.length+1);
  expect(after.cases).toHaveLength(1);
  expect(after.refunds).toEqual(before.refunds);
  expect(after.payments).toEqual(before.payments);
});

test("C3: closing a credit case without assessment cannot unfreeze new reservations or pending sends",async()=>{
  const f=await purchased(),a=await confirmation(f,40n);
  const pending=await transact(tx=>reserveRefund(tx,{...f,businessKey:id(),amountMinor:20n}));
  await transact(tx=>observeRefund(tx,f,a.refund.id,{...a.evidence,outcome:"failed",factKey:id()}));
  expect(await transact(tx=>observeRefund(tx,f,a.refund.id,a.evidence))).toBe("review");
  expect(await refundAssessments(f.paymentId)).toHaveLength(0);
  await h.client.query(`update ${schema}.adjustment_cases set state='closed',resolution='cash accepted; credit work unresolved' where payment_id=$1`,[f.paymentId]);
  await expect(transact(tx=>reserveRefund(tx,{...f,businessKey:id(),amountMinor:1n}))).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  const claim=await transact(tx=>claimRefund(tx,f,pending.id));
  expect(claim).toMatchObject({kind:"reconcile",refund:{status:"pending",sent_at:null}});
  expect(await successHooks(a.refund.id)).toBe("0");
  expect(await refundAssessments(f.paymentId)).toHaveLength(0);
});

test("T12: observation-only admission cannot consume the first refund send", async () => {
  const f = await fixture();
  const refund = await transact(tx => reserveRefund(tx, {...f, amountMinor: 60n}));
  const observation = await transact(tx => claimRefund(tx, f, refund.id, "observe"));
  expect(observation.kind).toBe("reconcile");
  expect(observation.refund.sent_at).toBeNull();
  expect(observation.refund.status).toBe("pending");
  await pool.query(`update ${schema}.refunds set lease_until=clock_timestamp()-interval '1 second' where id=$1`, [refund.id]);
  const send = await transact(tx => claimRefund(tx, f, refund.id));
  expect(send.kind).toBe("dispatch");
  expect(send.refund.sent_at).not.toBeNull();
});

test("T12: Paystack durable authorization allows one committed send and only recovery after restart", async () => {
  const { approvePaystackDispatch, paystackDispatchConsumer } = await import("../../src/orchestration/idempotency/paystack-dispatch");
  const f = await fixture("paystack");
  const refund = await transact(tx => reserveRefund(tx, {...f, amountMinor: 60n}));
  await insert(h.client, schema, "credential_versions", {id:id(),project_id:projectId,environment:"test",account_id:refund.account_id,
    purpose:"api",version:1,source:"environment",activated_at:new Date()});
  const claim = await transact(tx => claimRefund(tx, f, refund.id));
  const binding = {projectId,environment:"test",accountId:refund.account_id,provider:"paystack",merchantRef:"123"} as const;
  const request = {provider:"paystack",merchantRef:"123",environment:"test",apiVersion:API_VERSION,reference:refund.provider_ref,
    operation:"createRefund",region:"NG",method:"card",amount:{kind:"canonical_money",amountMinor:60n,currency:"USD"},
    operationId:refund.id,originalChargeId:claim.captureId,requestDigest:"a".repeat(64)} as const;
  const budget = {integrationId:"123",credentialVersion:1,deadlineMs:Date.now()+10_000};
  const consume = paystackDispatchConsumer(db,binding);
  expect(await consume(request,budget)).toEqual({decision:"denied"});
  await expect(transact(tx=>approvePaystackDispatch(tx,binding,{...request,region:"US"},budget,claim.lease!))).rejects.toThrow();
  await transact(tx => approvePaystackDispatch(tx,binding,request,budget,claim.lease!));
  expect(await consume({...request,method:"bank_transfer"},budget)).toEqual({decision:"denied"});
  expect(await consume({...request,apiVersion:"vNext"},budget)).toEqual({decision:"denied"});
  const decisions = await Promise.all([consume(request,budget),paystackDispatchConsumer(db,binding)(request,budget)]);
  expect(decisions.map(d=>d.decision).sort()).toEqual(["dispatch","recover"]);
  await pool.query(`update ${schema}.refunds set lease_until=clock_timestamp()-interval '1 second' where id=$1`, [refund.id]);
  expect(await paystackDispatchConsumer(db,binding)(request,budget)).toEqual({decision:"recover",requestDigest:request.requestDigest});
  expect(await paystackDispatchConsumer(db,binding)({...request,requestDigest:"b".repeat(64)},budget)).toEqual({decision:"denied"});
});

test("T12 read coordinator holds an unverified refund then recovers the original reference without a send", async () => {
  const {createRefundCoordinator}=await import("../../src/orchestration/reconciliation/refund");
  const f=await fixture("paystack","124");
  const r=await transact(tx=>reserveRefund(tx,{...f,amountMinor:60n}));
  let known=false,reads=0;
  const remoteId=id();
  const coordinator=createRefundCoordinator(db,async terms=>{
    expect(terms.reference).toBe(r.provider_ref);
    expect(terms.amount.amountMinor).toBe(60n);
    const scope={provider:"paystack" as const,merchantRef:"124",environment:"test" as const,apiVersion:API_VERSION};
    return {...{scope,region:"NG",method:"card" as const},getRefund:async request=>{
      expect(request.reference).toBe(r.provider_ref);
      expect(request.originalChargeId).toBe(terms.captureId);
      reads++;
      const at=Date.now();
      return {observations:[{...scope,reference:r.provider_ref,schemaVersion:1,source:"api_read",resource:"refund",
        observedAt:at,effectiveAt:at,ids:{charge:terms.captureId,refund:remoteId},amount:request.amount,
        ...(known?{outcome:"verified_success" as const,reason:"confirmed" as const,nextAction:"none" as const}:
          {outcome:"pending" as const,reason:"processing" as const,nextAction:"verify" as const})}]};
    }};
  });
  const budget=()=>({deadline:Date.now()+10_000,reserveMs:1000});
  expect(await coordinator.observe(f,r.id,budget())).toBe("retry");
  expect((await rows(f.paymentId))[0]).toMatchObject({status:"pending",amount_minor:"60"});
  await pool.query(`update ${schema}.refunds set lease_until=clock_timestamp()-interval '1 second' where id=$1`,[r.id]);
  expect((await transact(tx=>claimRefund(tx,f,r.id))).kind).toBe("dispatch");
  await pool.query(`update ${schema}.refunds set lease_until=clock_timestamp()-interval '1 second' where id=$1`,[r.id]);
  await pool.query(`update ${schema}.job_leases set started_at=clock_timestamp()-interval '5 seconds' where project_id=$1 and environment='test'`,[projectId]);
  known=true;
  expect(await coordinator.observe(f,r.id,budget())).toBe("applied");
  expect((await rows(f.paymentId))[0]).toMatchObject({status:"succeeded",amount_minor:"60"});
  expect(reads).toBe(2);
});

test("T12 a later observation generation cannot mint an approval for an earlier possible Paystack send", async () => {
  const {approvePaystackDispatch}=await import("../../src/orchestration/idempotency/paystack-dispatch");
  const f=await fixture("paystack","125");
  const r=await transact(tx=>reserveRefund(tx,{...f,amountMinor:60n}));
  await insert(h.client,schema,"credential_versions",{id:id(),project_id:projectId,environment:"test",account_id:r.account_id,
    purpose:"api",version:1,source:"environment",activated_at:new Date()});
  expect((await transact(tx=>claimRefund(tx,f,r.id))).kind).toBe("dispatch");
  await pool.query(`update ${schema}.refunds set lease_until=clock_timestamp()-interval '1 second' where id=$1`,[r.id]);
  const observed=await transact(tx=>claimRefund(tx,f,r.id,"observe"));
  const binding={projectId,environment:"test",accountId:r.account_id,provider:"paystack",merchantRef:"125"} as const;
  const request={provider:"paystack",merchantRef:"125",environment:"test",apiVersion:API_VERSION,reference:r.provider_ref,
    operation:"createRefund",region:"NG",method:"card",amount:{kind:"canonical_money",amountMinor:60n,currency:"USD"},
    operationId:r.id,originalChargeId:observed.captureId,requestDigest:"a".repeat(64)} as const;
  await expect(transact(tx=>approvePaystackDispatch(tx,binding,request,{integrationId:"125",credentialVersion:1,
    deadlineMs:Date.now()+10000},observed.lease!))).rejects.toMatchObject({code:"VALIDATION_ERROR"});
});

test("T12 actual Paystack adapter with durable consumer sends one POST across lost reply and reconstructed adapter",async()=>{
  const {approvePaystackDispatch,paystackDispatchConsumer}=await import("../../src/orchestration/idempotency/paystack-dispatch");
  const {paystack,paystackRequestDigest}=await import("../../src/infra/providers/paystack");
  const {API_VERSION,endpoints}=await import("../../src/infra/providers/paystack/manifest");
  const f=await fixture("paystack","126","9007199254740993");
  const refund=await transact(tx=>reserveRefund(tx,{...f,amountMinor:60n}));
  await insert(h.client,schema,"credential_versions",{id:id(),project_id:projectId,environment:"test",account_id:refund.account_id,
    purpose:"api",version:1,source:"environment",activated_at:new Date()});
  const claim=await transact(tx=>claimRefund(tx,f,refund.id));
  const scope={provider:"paystack",merchantRef:"126",environment:"test",apiVersion:API_VERSION} as const;
  const binding={projectId,environment:"test",accountId:refund.account_id,provider:"paystack",merchantRef:"126"} as const;
  const base={...scope,operation:"createRefund",reference:refund.provider_ref,region:"NG",method:"card",
    amount:{kind:"canonical_money",amountMinor:60n,currency:"USD"},operationId:refund.id,originalChargeId:claim.captureId} as const;
  const body=JSON.stringify({transaction:claim.captureId,amount:60,currency:"USD",reference:refund.provider_ref});
  const request={...base,requestDigest:paystackRequestDigest(base,"POST","/refund",body)};
  const budget={integrationId:"126",credentialVersion:1,deadlineMs:Date.now()+20_000};
  await transact(tx=>approvePaystackDispatch(tx,binding,request,budget,claim.lease!));
  const capabilities=(["createRefund","getRefund"] as const).map(operation=>({operation,region:"NG",method:"card" as const,currency:"USD" as const,
    minMinor:1n,maxMinor:100n,apiVersion:API_VERSION,endpoints:[endpoints[operation]!]}));
  const make=()=>paystack({scope,capabilities,resolveAccount:()=>({credential:{scope,readSecret:()=>"sk_test_synthetic"},
    integrationId:"126",verification:{method:"operator_attested_binding",evidenceRef:"synthetic-approval",verifiedAtMs:Date.now()-1,credentialVersion:1},
    capabilities,startsEnabled:true}),operationContext:()=>({deadlineMs:budget.deadlineMs}),consumeDispatch:paystackDispatchConsumer(db,binding),
    resolveSigning:()=>({scope,integrationId:"126",policy:{mode:"current"},keys:[]})});
  const response=(data:unknown[])=>new Response(JSON.stringify({status:true,data,meta:{total:data.length,pageCount:1,page:1}}),
    {headers:{"content-type":"application/json"}});
  const fetch=vi.fn<typeof globalThis.fetch>().mockRejectedValueOnce(new Error("synthetic lost reply"))
    .mockResolvedValueOnce(response([])).mockResolvedValueOnce(response([{id:"9007199254740994",transaction:claim.captureId,
      reference:refund.provider_ref,integration:"126",domain:"test",currency:"USD",amount:60,status:"processed"}]));
  vi.stubGlobal("fetch",fetch);
  try {
    expect((await make().createRefund(request)).reviewRequired).toBe(true);
    expect((await make().createRefund(request)).observations[0]?.outcome).toBe("verified_success");
    expect(fetch.mock.calls.map(call=>call[1]?.method)).toEqual(["POST","GET","GET"]);
  } finally {vi.unstubAllGlobals();}
});

test("T12 ambiguous Flutterwave reservation has one assigned durable review across restart",async()=>{
  const {createRefundCoordinator}=await import("../../src/orchestration/reconciliation/refund");
  const f=await fixture("flutterwave","127","9007199254740993");
  const r=await transact(tx=>reserveRefund(tx,{...f,amountMinor:60n}));
  const claim=await transact(tx=>claimRefund(tx,f,r.id));
  expect(claim.kind).toBe("dispatch");
  await pool.query(`update ${schema}.refunds set lease_until=clock_timestamp()-interval '1 second' where id=$1`,[r.id]);
  const resolve=vi.fn(async()=>{throw new Error("Unknown v3 refund ID must never be read by charge alone");});
  const options=()=>({deadline:Date.now()+10000,reserveMs:1000});
  expect(await createRefundCoordinator(db,resolve).observe(f,r.id,options())).toBe("review");
  const cases=await h.client.query(`select * from ${schema}.adjustment_cases where payment_id=$1`,[f.paymentId]);
  expect(cases.rows).toHaveLength(1);
  expect(cases.rows[0]).toMatchObject({state:"open",assigned_to:"refund-review",resolution:null});
  expect(cases.rows[0].deadline).toBeInstanceOf(Date);
  expect(cases.rows[0].next_reconcile_at).toBeInstanceOf(Date);
  // A due case remains assigned even after follow-up; repeated workers notify only once.
  const caseId=cases.rows[0].id;
  await h.client.query(`update ${schema}.adjustment_cases set deadline=clock_timestamp()-interval '1 second' where id=$1`,[caseId]);
  const {followUpLocalCase}=await import("../../src/orchestration/reconciliation/cases");
  expect(await transact(tx=>followUpLocalCase(tx,f,caseId,f.destination))).toBe("review");
  expect(await transact(tx=>followUpLocalCase(tx,f,caseId,f.destination))).toBe("review");
  expect((await h.client.query(`select id from ${schema}.audit_logs where resource_ref=$1 and action='case.review.overdue'`,[caseId])).rowCount).toBe(1);
  expect((await h.client.query(`select state,resolution from ${schema}.adjustment_cases where id=$1`,[caseId])).rows[0]).toEqual({state:"open",resolution:null});

  await pool.query(`update ${schema}.job_leases set started_at=clock_timestamp()-interval '5 seconds' where project_id=$1`,[projectId]);
  await createRefundCoordinator(db,resolve).observe(f,r.id,options());
  expect((await h.client.query(`select id from ${schema}.adjustment_cases where payment_id=$1`,[f.paymentId])).rowCount).toBe(1);
  expect((await h.client.query(`select id from ${schema}.audit_logs where resource_ref=$1 and action='refund.read.review'`,[r.id])).rowCount).toBe(1);
  expect(resolve).not.toHaveBeenCalled();
  expect((await rows(f.paymentId))[0]).toMatchObject({id:r.id,amount_minor:"60",status:"sending"});
  await expect(transact(tx=>reserveRefund(tx,{...f,businessKey:id(),amountMinor:60n}))).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  expect((await transact(tx=>claimRefund(tx,f,r.id))).kind).not.toBe("dispatch");
});

test("F19 busy refund discovery uses the reservation ID and preserves an overdue local review",async()=>{
  const {dueCandidates}=await import("../../src/orchestration/reconciliation/due");
  const {acquireLease,releaseLease,resourceKey}=await import("../../src/orchestration/reconciliation/leases");
  const {createRefundCoordinator}=await import("../../src/orchestration/reconciliation/refund");
  const f=await fixture(),refund=await transact(tx=>reserveRefund(tx,{...f,amountMinor:60n}));
  const send=await transact(tx=>claimRefund(tx,f,refund.id));
  expect(send.kind).toBe("dispatch");
  // An exact early due time isolates this candidate from other reservations in the suite.
  await pool.query(`update ${schema}.refunds set next_reconcile_at='1900-01-01T00:00:00Z' where id=$1`,[refund.id]);
  const first=()=>transact(tx=>dueCandidates(tx,f,"money",1,undefined,true));
  expect(await first()).toMatchObject([{kind:"refund",id:refund.id,provider_due:true}]);
  const claim=await acquireLease(db,f,resourceKey(refund.account_id,"refund",refund.id),60000);
  expect(claim).not.toBeNull();
  expect(await first()).not.toContainEqual(expect.objectContaining({id:refund.id}));
  const c=await h.connect();
  try {
    await c.query("begin");
    await c.query("SET LOCAL session_replication_role = replica");
    await c.query(`update ${schema}.refunds set sent_at=clock_timestamp()-interval '73 hours' where id=$1`,[refund.id]);
    await c.query("commit");
  } finally {await h.close(c);}
  expect(await first()).toMatchObject([{id:refund.id,provider_due:false}]);
  const resolve=vi.fn(async()=>{throw new Error("Busy refund must not call the provider");});
  const coordinator=createRefundCoordinator(db,resolve);
  expect(await coordinator.observe(f,refund.id,{deadline:Date.now()+10000,reserveMs:1000,reviewOnly:true})).toBe("review");
  expect(resolve).not.toHaveBeenCalled();
  expect(await first()).not.toContainEqual(expect.objectContaining({id:refund.id}));
  expect((await rows(f.paymentId))[0]).toMatchObject({id:refund.id,amount_minor:"60",status:"sending"});
  await expect(transact(tx=>reserveRefund(tx,{...f,businessKey:id(),amountMinor:60n}))).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  expect(await releaseLease(db,claim!)).toBe(true);
  await pool.query(`update ${schema}.job_leases set started_at=clock_timestamp()-interval '4 seconds' where id=$1`,[claim!.id]);
  expect(await first()).toMatchObject([{id:refund.id,provider_due:true}]);
});

test("ECO-05 persisted allocations serialize overlapping returns and replay normalized intent",async()=>{
  const terms={lineItems:[{lineId:"shirt",quantity:2,unitAmountMinor:"2500",discountMinor:"500",taxMinor:"450"},
    {lineId:"book",quantity:1,unitAmountMinor:"1500",discountMinor:"0",taxMinor:"150"}],shippingMinor:"800",shippingTaxMinor:"0"};
  const f=await fixture("stripe","123",id(),terms,"7400");
  const request={...f,reason:"returned",items:[{lineId:"shirt",quantity:1}]};
  const first=await transact(tx=>reserveRefund(tx,request));
  expect(first.amount_minor).toBe("2475");
  expect(first.allocation).toMatchObject({version:1,lines:[{lineId:"shirt",quantity:1}]});
  await expect(transact(tx=>reserveRefund(tx,{...request,businessKey:id()}))).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  await expect(transact(tx=>reserveRefund(tx,{...request,reason:"changed"}))).rejects.toMatchObject({code:"IDEMPOTENCY_CONFLICT"});
  expect((await transact(tx=>reserveRefund(tx,request))).id).toBe(first.id);
  const claim=await transact(tx=>claimRefund(tx,f,first.id));
  await transact(tx=>observeRefund(tx,f,first.id,{...claim.lease!,factKey:id(),outcome:"failed",accountId:first.account_id,
    captureId:claim.captureId,reference:first.provider_ref,amountMinor:2475n,currency:"USD",actorRef:f.actorRef}));
  const second=await transact(tx=>reserveRefund(tx,{...request,businessKey:id(),items:[{lineId:"book",quantity:1},{lineId:"shirt",quantity:2}]}));
  expect(second.amount_minor).toBe("6600");
  expect((await transact(tx=>reserveRefund(tx,{...request,businessKey:second.business_key,items:[{lineId:"shirt",quantity:2},{lineId:"book",quantity:1}]}))).id).toBe(second.id);
});
test("scoped create/get/list reauthorize every call, including replay",async()=>{
  const {createRefundService}=await import("../../src/domain/refunds");
  const f=await fixture();
  let permitted=true;
  const authorize=vi.fn(async()=>permitted);
  const service=createRefundService(db,authorize);
  const r=await service.create({...f,reason:"return",amountMinor:30n});
  expect((await service.get(f,r.id)).id).toBe(r.id);
  expect(await service.list(f)).toMatchObject([{id:r.id}]);
  const other=await fixture();
  await expect(service.get(other,r.id)).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  permitted=false;
  await expect(service.create({...f,reason:"return",amountMinor:30n})).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  await expect(service.get(f,r.id)).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  await expect(service.list(f)).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  expect(authorize).toHaveBeenCalledTimes(7);
  expect(await rows(f.paymentId)).toHaveLength(1);
});
test("T12 dispatch commits exact scope before transport; replay after lease expiry cannot send again",async()=>{
  const {dispatchRefund}=await import("../../src/domain/refunds");
  const f=await fixture("stripe","123","ch_synthetic");
  const r=await transact(tx=>reserveRefund(tx,{...f,amountMinor:60n,reason:"returned"}));
  let persistedAtSend:unknown;
  const send=vi.fn(async()=>{
    const persisted=await h.client.query(`select status,sent_at from ${schema}.refunds where id=$1`,[r.id]);
    persistedAtSend=persisted.rows[0];
    throw new Error("synthetic process lost response");
  });
  const resolve=vi.fn(async (terms:import("../../src/domain/refunds").RefundDispatchTerms)=>({
    apiVersion:"2025-03-31.basil",region:"US",method:"card" as const,
    connect:async()=>({scope:{provider:terms.binding.provider,merchantRef:terms.binding.merchantRef,
      environment:terms.binding.environment,apiVersion:"2025-03-31.basil"},createRefund:send})
  }));
  await dispatchRefund(db,f,r.id,resolve);
  expect(send).toHaveBeenCalledTimes(1);
  expect(persistedAtSend).toMatchObject({status:"sending",sent_at:expect.any(Date)});
  await pool.query(`update ${schema}.refunds set lease_until=clock_timestamp()-interval '61 seconds' where id=$1`,[r.id]);
  await dispatchRefund(db,f,r.id,resolve);
  expect(send).toHaveBeenCalledTimes(1);
  expect((await rows(f.paymentId))[0]).toMatchObject({amount_minor:"60"});
  await expect(transact(tx=>reserveRefund(tx,{...f,businessKey:id(),amountMinor:60n}))).rejects.toMatchObject({code:"VALIDATION_ERROR"});
});

test("F11 partial refund retains access, then full verified refund revokes only its own purchase grant",async()=>{
  const f=await fixture(),other=await fixture("stripe","123",id(),{},"100",f.customerId);
  for(const p of [f,other]){
    const payment=(await h.client.query(`select order_id from ${schema}.payments where id=$1`,[p.paymentId])).rows[0];
    const common={project_id:projectId,environment:"test",customer_id:p.customerId,payment_id:p.paymentId};
    const receipt=id();
    await insert(h.client,schema,"purchase_receipts",{...common,id:receipt,order_id:payment.order_id,issued_at:new Date()});
    await insert(h.client,schema,"entitlement_grants",{...common,id:id(),receipt_id:receipt,feature_key:"download",valid_from:new Date()});
  }
  for(const amount of [40n,60n]){
    const r=await transact(tx=>reserveRefund(tx,{...f,businessKey:id(),amountMinor:amount}));
    const claim=await transact(tx=>claimRefund(tx,f,r.id));
    await transact(tx=>observeRefund(tx,f,r.id,{...claim.lease!,factKey:id(),outcome:"succeeded",accountId:r.account_id,
      captureId:claim.captureId,reference:r.provider_ref,amountMinor:amount,currency:r.currency,actorRef:f.actorRef,remoteId:"re_"+r.id}));
    const grants=(await h.client.query(`select payment_id,revoked_at from ${schema}.entitlement_grants where customer_id=$1`,[f.customerId])).rows;
    expect(grants.find(g=>g.payment_id===other.paymentId).revoked_at).toBeNull();
    if(amount===40n) expect(grants.find(g=>g.payment_id===f.paymentId).revoked_at).toBeNull();
    else {
      expect(grants.find(g=>g.payment_id===f.paymentId).revoked_at).toBeInstanceOf(Date);
      await h.client.query(`update ${schema}.refunds set lease_until=clock_timestamp()-interval '1 second' where id=$1`,[r.id]);
      const read=await transact(tx=>claimRefund(tx,f,r.id,"observe"));
      await transact(tx=>recordRefundReversal(tx,f,r.id,{...read.lease!,factKey:id(),outcome:"reversed",accountId:r.account_id,
        captureId:read.captureId,reference:r.provider_ref,amountMinor:amount,currency:r.currency,actorRef:f.actorRef,remoteId:"re_"+r.id}));
      expect((await h.client.query(`select payment_id,revoked_at from ${schema}.entitlement_grants where customer_id=$1`,[f.customerId])).rows).toEqual(grants);
      expect((await h.client.query(`select refund_status from ${schema}.payments where id=$1`,[f.paymentId])).rows[0].refund_status).toBe("partial");
    }
  }
});

test("ECO-05 concurrent returns of the same line reserve only one quantity behind a payment barrier",async()=>{
  const f=await fixture("stripe","123",id(),{lineItems:[{lineId:"a",quantity:2,unitAmountMinor:"50",discountMinor:"1",taxMinor:"1"}],shippingMinor:"0",shippingTaxMinor:"0"});
  const blocker=await pool.connect();
  let pending:Promise<PromiseSettledResult<unknown>[]>;
  try {
    await blocker.query("begin");
    await blocker.query(`select id from ${schema}.payments where id=$1 for update`,[f.paymentId]);
    const pid=(await blocker.query("select pg_backend_pid() as pid")).rows[0].pid;
    pending=Promise.allSettled([f,{...f,businessKey:id()}].map(r=>transact(tx=>reserveRefund(tx,{...r,reason:"return",items:[{lineId:"a",quantity:1}]}))));
    await barrier(pid);
  } finally {await blocker.query("rollback");blocker.release();}
  const results=await pending!;
  expect(results.filter(r=>r.status==="fulfilled")).toHaveLength(1);
  expect(results.filter(r=>r.status==="rejected")).toHaveLength(1);
  expect(await rows(f.paymentId)).toMatchObject([{amount_minor:"50",status:"pending"}]);
});

test.each(["dispute","disabled","case","expired","replaced","control"] as const)(
  "F1: final dispatch admission after connection setup (%s)",async change=>{
  const f=await fixture("stripe","123","ch_synthetic");
  const r=await transact(tx=>reserveRefund(tx,{...f,amountMinor:60n,reason:"returned"}));
  let connected=false;
  const send=vi.fn(async()=>{throw new Error("synthetic lost response");});
  let owner:string|undefined;
  await dispatchRefund(db,f,r.id,async terms=>({
    apiVersion:"2025-03-31.basil",region:"US",method:"card",
    connect:async()=>{
      // The independent administrative session commits before connect returns.
      if(change==="dispute") await h.client.query(`update ${schema}.payments set dispute_status='open' where id=$1`,[f.paymentId]);
      if(change==="disabled") await h.client.query(`update ${schema}.merchant_provider_accounts set disabled_at=clock_timestamp() where id=$1`,[r.account_id]);
      if(change==="case") await insert(h.client,schema,"adjustment_cases",{
        id:id(),project_id:f.projectId,environment:f.environment,customer_id:f.customerId,payment_id:f.paymentId,
        account_id:r.account_id,case_ref:id(),kind:"refund_inconsistent",state:"open",
        assigned_to:"synthetic-review",deadline:new Date(Date.now()+60000)
      });
      if(change==="expired" || change==="replaced") {
        await h.client.query(`update ${schema}.refunds set lease_until=clock_timestamp()-interval '1 second' where id=$1`,[r.id]);
        if(change==="replaced") owner=(await transact(tx=>claimRefund(tx,f,r.id,"observe"))).lease!.owner;
      }
      connected=true;
      return {scope:{provider:terms.binding.provider,merchantRef:terms.binding.merchantRef,environment:terms.binding.environment,
        apiVersion:"2025-03-31.basil"},createRefund:send};
    }
  }));
  expect(connected).toBe(true);
  expect(send).toHaveBeenCalledTimes(change==="control"?1:0);
  const persisted=(await h.client.query(`select * from ${schema}.refunds where id=$1`,[r.id])).rows[0];
  expect(persisted.amount_minor).toBe("60");
  expect(persisted.status).toBe(["dispute","disabled","case"].includes(change)?"needs_attention":"sending");
  if(change==="replaced") expect(persisted.lease_owner).toBe(owner);
  const denied=(await h.client.query(`select facts from ${schema}.payment_events where refund_id=$1 and kind='refund_dispatch_denied'`,[r.id])).rows;
  expect(denied).toHaveLength(change==="control"?0:1);
  if(change!=="control") expect(denied[0].facts.reason).toBe(["expired","replaced"].includes(change)?"lease_lost":"eligibility_changed");
  await expect(transact(tx=>reserveRefund(tx,{...f,businessKey:id(),amountMinor:60n}))).rejects.toMatchObject({code:"VALIDATION_ERROR"});
});

test.each(["payment","credits"] as const)("F2: authoritative individual reversal preserves %s history, corrects projection and freezes automation",async mode=>{
  const f=mode==="credits"?await purchased():await fixture();
  const c=await confirmation(f,100n);
  const remoteId="re_synthetic_reversal";
  await transact(tx=>observeRefund(tx,f,c.refund.id,{...c.evidence,remoteId}));
  const before=await correctionSnapshot(f);
  expect(before.payments[0].refund_status).toBe("full");
  await h.client.query(`update ${schema}.refunds set lease_until=clock_timestamp()-interval '1 second' where id=$1`,[c.refund.id]);
  const claim=await transact(tx=>claimRefund(tx,f,c.refund.id,"observe"));
  const e={...c.evidence,...claim.lease!,factKey:id(),remoteId,outcome:"reversed" as const};
  // An expired worker cannot correct the projection, even with a matching remote ID.
  expect(await transact(tx=>recordRefundReversal(tx,f,c.refund.id,{...e,...{owner:c.evidence.owner,generation:c.evidence.generation}}))).toBe("stale");
  expect((await correctionSnapshot(f)).payments[0].refund_status).toBe("full");
  for(const wrong of [{remoteId:"re_other"},{amountMinor:99n},{captureId:"ch_other"},{accountId:id()},{reference:"other"}]) {
    expect(await transact(tx=>recordRefundReversal(tx,f,c.refund.id,{...e,...wrong,factKey:id()}))).toBe("review");
    expect((await rows(f.paymentId))[0].status).toBe("succeeded");
  }
  const prior=await correctionSnapshot(f);
  await expect(transact(async tx=>{
    await recordRefundReversal(tx,f,c.refund.id,e);
    throw Error("synthetic rollback");
  })).rejects.toThrow();
  expect(await correctionSnapshot(f)).toEqual(prior);
  expect(await transact(tx=>recordRefundReversal(tx,f,c.refund.id,e))).toBe("applied");
  const corrected=await correctionSnapshot(f);
  expect(corrected.refunds[0].status).toBe("reversed");
  expect(corrected.payments[0]).toMatchObject({refund_status:"none",status:"succeeded"});
  expect(corrected.events.filter((event:{kind:string})=>event.kind==="refund_reversal_correction")).toHaveLength(1);
  expect(corrected.events).toEqual(expect.arrayContaining(before.events));
  expect(corrected.assessments).toEqual(before.assessments);
  expect(corrected.ledger).toEqual(before.ledger);
  expect(corrected.lots).toEqual(before.lots);
  expect(await successHooks(c.refund.id)).toBe("1");
  expect(await transact(tx=>recordRefundReversal(tx,f,c.refund.id,e))).toBe("replayed");
  expect(await correctionSnapshot(f)).toEqual(corrected);
  await expect(transact(tx=>reserveRefund(tx,{...f,businessKey:id(),amountMinor:1n}))).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  if(mode==="credits") expect(corrected.cases).toEqual(expect.arrayContaining([expect.objectContaining({
    kind:"refund_credit_pending",resolution:null
  })]));
});

test("T12: SIGKILL after accepted refund, separate restart and cache eviction cannot send twice",async()=>{
  const {spawn}=await import("node:child_process");
  const {fileURLToPath}=await import("node:url");
  const f=await fixture("stripe","123","ch_exit");
  const r=await transact(tx=>reserveRefund(tx,{...f,amountMinor:60n,reason:"returned"}));
  // The parent acts as the synthetic remote service; its accepted record survives worker death.
  const accepted:{reference:string;amount:string;accountId:string;captureId:string;generation:string;owner:string}[]=[];
  const script=`
    import {Pool} from "pg";
    import {parseConfig} from "./src/foundation/config";
    import {createDatabaseClientFromConfig} from "./src/infra/database/client";
    import {dispatchRefund} from "./src/domain/refunds";
    process.once("message", async input=>{
      const pool=new Pool({connectionString:input.url,options:"-c role="+input.role});
      const db=createDatabaseClientFromConfig(parseConfig({environment:"test",deployment:"local",database:pool,schema:input.schema}));
      try {
        const row=await dispatchRefund(db,input.scope,input.refundId,async terms=>({
          apiVersion:"2025-03-31.basil",region:"US",method:"card",
          connect:async()=>({
            scope:{provider:terms.binding.provider,merchantRef:terms.binding.merchantRef,environment:terms.binding.environment,apiVersion:"2025-03-31.basil"},
            createRefund:async request=>{
              process.send({kind:"accepted",reference:request.reference,amount:request.amount.amountMinor.toString(),
                accountId:terms.binding.accountId,captureId:request.originalChargeId,...terms.claim.lease});
              // The remote accepts, but the caller never receives its response.
              return new Promise(()=>{});
            }
          })
        }));
        process.send({kind:"returned",status:row.status});
      } catch {process.send({kind:"error"});}
      finally {await db.close();await pool.end();process.disconnect();}
    });
  `;
  async function worker(killAfterAcceptance:boolean) {
    const child=spawn(process.execPath,["--experimental-transform-types","--import",fileURLToPath(new URL("./exit-fixtures/loader.mjs",import.meta.url)),
      "--input-type=module","-e",script],{cwd:fileURLToPath(new URL("../..",import.meta.url)),stdio:["ignore","ignore","pipe","ipc"]});
    const exited=once(child,"exit");
    let stderr="";
    child.stderr?.on("data",chunk=>{stderr+=String(chunk);});
    try {
      const message= new Promise<Record<string,string>>((resolve,reject)=>{
        const timer=setTimeout(()=>reject(Error("Refund worker boundary timed out")),10000);
        child.once("message",value=>{clearTimeout(timer);resolve(value as Record<string,string>);});
        child.once("error",error=>{clearTimeout(timer);reject(error);});
        child.once("exit",()=>{clearTimeout(timer);reject(Error("Refund worker exited before boundary: "+stderr));});
      });
      child.send({url:h.databaseUrl,role:roles.runtime,schema,scope:f,refundId:r.id});
      const m=await message;
      if(killAfterAcceptance) {
        expect(m.kind).toBe("accepted");
        accepted.push({reference:m.reference!,amount:m.amount!,accountId:m.accountId!,captureId:m.captureId!,generation:m.generation!,owner:m.owner!});
        expect((await rows(f.paymentId))[0].status).toBe("sending");
        expect((await h.client.query(`select remote_id from ${schema}.refunds where id=$1`,[r.id])).rows[0].remote_id).toBeNull();
        child.kill("SIGKILL");
        expect(await exited).toEqual([null,"SIGKILL"]);
      } else {
        expect(m).toEqual({kind:"returned",status:"sending"});
        expect(await exited).toEqual([0,null]);
      }
    } finally {
      if(child.exitCode===null && child.signalCode===null) {child.kill("SIGKILL");await exited;}
    }
  }
  await worker(true);
  // Simulate the 61-second retry against committed records rather than sleeping.
  await h.client.query(`update ${schema}.refunds set lease_until=clock_timestamp()-interval '1 second' where id=$1`,[r.id]);
  await worker(false);
  await h.client.query(`update ${schema}.idempotency_keys set safe_response=null,cache_until=clock_timestamp()-interval '49 hours' where resource_id=$1`,[r.id]);
  expect((await transact(tx=>reserveRefund(tx,{...f,amountMinor:60n,reason:"returned"}))).id).toBe(r.id);
  await worker(false);
  expect(accepted).toHaveLength(1);
  expect(accepted[0]).toMatchObject({reference:r.provider_ref,amount:"60",accountId:r.account_id,captureId:"ch_exit"});
  const dispatch=(await h.client.query(`select facts from ${schema}.payment_events where refund_id=$1 and kind='refund_dispatch'`,[r.id])).rows;
  expect(dispatch).toHaveLength(1);
  expect(dispatch[0].facts).toMatchObject({apiVersion:"2025-03-31.basil",region:"US",method:"card",reference:r.provider_ref,
    amount:{amountMinor:"60",currency:"USD"},originalChargeId:"ch_exit"});
  await expect(transact(tx=>reserveRefund(tx,{...f,businessKey:id(),amountMinor:60n}))).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  // The shared read owner cannot discover an unknown Stripe refund ID after this lost reply.
  const {createRefundCoordinator}=await import("../../src/orchestration/reconciliation/refund");
  const unavailable=vi.fn(async()=>{throw Error("No bound remote refund ID");});
  expect(await createRefundCoordinator(db,unavailable).observe(f,r.id,{deadline:Date.now()+10000,reserveMs:1000})).toBe("review");
  expect(unavailable).not.toHaveBeenCalled();
  expect((await rows(f.paymentId))[0].status).toBe("sending");
  const recovered=await transact(tx=>claimRefund(tx,f,r.id,"observe"));
  const evidence={...accepted[0]!,factKey:id(),amountMinor:60n,currency:"USD",remoteId:"re_exit",actorRef:"synthetic-reader",outcome:"failed" as const};
  expect(await transact(tx=>observeRefund(tx,f,r.id,evidence))).toBe("stale");
  // The trusted synthetic read has the individual ID and stored correlation, not charge-only matching.
  expect(await transact(tx=>observeRefund(tx,f,r.id,{...evidence,...recovered.lease!,factKey:id(),outcome:"succeeded"}))).toBe("applied");
  expect(await rows(f.paymentId)).toMatchObject([{id:r.id,status:"succeeded",amount_minor:"60"}]);
  expect(await successHooks(r.id)).toBe("1");
  console.info("T12 SIGKILL: accepted=1, restarted=2, cache evicted, stale rejected, confirmed=60");
});

test("T12: Paystack duplicate POST response recovers by exact reference; equal partials retain individual identity",async()=>{
  const {approvePaystackDispatch,paystackDispatchConsumer}=await import("../../src/orchestration/idempotency/paystack-dispatch");
  const {paystack}=await import("../../src/infra/providers/paystack");
  const {API_VERSION,endpoints}=await import("../../src/infra/providers/paystack/manifest");
  const {createRefundCoordinator}=await import("../../src/orchestration/reconciliation/refund");
  const f=await fixture("paystack","130","9007199254740993");
  const refunds=await Promise.all([1,2].map(()=>transact(tx=>reserveRefund(tx,{...f,businessKey:id(),amountMinor:40n}))));
  const accountId=refunds[0]!.account_id;
  await insert(h.client,schema,"credential_versions",{id:id(),project_id:projectId,environment:"test",account_id:accountId,
    purpose:"api",version:1,source:"environment",activated_at:new Date()});
  const scope={provider:"paystack",merchantRef:"130",environment:"test",apiVersion:API_VERSION} as const;
  const binding={projectId,environment:"test",accountId,provider:"paystack",merchantRef:"130"} as const;
  const capabilities=(["createRefund","getRefund"] as const).map(operation=>({operation,region:"NG",method:"card" as const,currency:"USD" as const,
    minMinor:1n,maxMinor:100n,apiVersion:API_VERSION,endpoints:[endpoints[operation]!]}));
  const make=()=>paystack({scope,capabilities,resolveAccount:()=>({credential:{scope,readSecret:()=>"sk_test_synthetic"},
    integrationId:"130",verification:{method:"operator_attested_binding",evidenceRef:"synthetic-approval",verifiedAtMs:Date.now()-1,credentialVersion:1},
    capabilities,startsEnabled:true}),operationContext:()=>({deadlineMs:Date.now()+20000}),consumeDispatch:paystackDispatchConsumer(db,binding),
    resolveSigning:()=>({scope,integrationId:"130",policy:{mode:"current"},keys:[]})});
  const remoteIds=["9007199254740994","9007199254740995"];
  const lookup=(reference:string,status:string)=>{
    const index=refunds.findIndex(r=>r.provider_ref===reference);
    const data=[{id:remoteIds[index],transaction:"9007199254740993",reference,integration:"130",domain:"test",currency:"USD",amount:40,status}];
    return new Response(JSON.stringify({status:true,data,meta:{total:1,pageCount:1,page:1}}),{headers:{"content-type":"application/json"}});
  };
  let settled=false;
  const fetch=vi.fn<typeof globalThis.fetch>(async (url,init)=>{
    if(init?.method==="POST") return new Response(JSON.stringify({status:false,message:"duplicate"}),{status:409,headers:{"content-type":"application/json"}});
    const reference=new URL(String(url)).searchParams.get("reference")!;
    return lookup(reference,settled?"processed":"pending");
  });
  vi.stubGlobal("fetch",fetch);
  try {
    for(const r of refunds) {
      const row=await dispatchRefund(db,f,r.id,async terms=>({
        apiVersion:API_VERSION,region:"NG",method:"card",
        connect:async request=>{
          await transact(tx=>approvePaystackDispatch(tx,binding,request,{integrationId:"130",credentialVersion:1,deadlineMs:Date.now()+20000},terms.claim.lease!));
          return make();
        }
      }));
      expect(row.status).toBe("processing");
      expect(row.remote_id).toBe(remoteIds[refunds.indexOf(r)]);
    }
    settled=true;
    for(const r of refunds) {
      await h.client.query(`update ${schema}.refunds set lease_until=clock_timestamp()-interval '1 second' where id=$1`,[r.id]);
      await h.client.query(`update ${schema}.job_leases set started_at=clock_timestamp()-interval '5 seconds' where project_id=$1`,[projectId]);
      expect(await createRefundCoordinator(db,async()=>({...make(),region:"NG",method:"card"})).observe(f,r.id,
        {deadline:Date.now()+10000,reserveMs:1000})).toBe("applied");
      expect(await successHooks(r.id)).toBe("1");
    }
    expect(fetch.mock.calls.map(call=>call[1]?.method)).toEqual(["POST","GET","POST","GET","GET","GET"]);
    expect(await rows(f.paymentId)).toMatchObject([{amount_minor:"40",status:"succeeded"},{amount_minor:"40",status:"succeeded"}]);
  } finally {vi.unstubAllGlobals();}
});

test("T12: Stripe real adapter persists the individual pending refund, then exact read recovers without replay",async()=>{
  const {stripe}=await import("../../src/infra/providers/stripe");
  const {createRefundCoordinator}=await import("../../src/orchestration/reconciliation/refund");
  const f=await fixture("stripe","acct_synthetic","ch_synthetic");
  const r=await transact(tx=>reserveRefund(tx,{...f,amountMinor:60n}));
  const binding=(await h.client.query(`select merchant_ref from ${schema}.merchant_provider_accounts where id=$1`,[r.account_id])).rows[0];
  const scope={provider:"stripe",merchantRef:binding.merchant_ref as string,environment:"test",apiVersion:"2025-03-31.basil"} as const;
  const caps=[{operation:"createRefund",endpoints:[{method:"POST",path:"/v1/refunds"}]},
    {operation:"getRefund",endpoints:[{method:"GET",path:"/v1/refunds/:id"}]}] as const;
  const capabilities=caps.map(c=>({...c,region:"US",method:"card" as const,currency:"USD" as const,minMinor:1n,maxMinor:100n,apiVersion:scope.apiVersion}));
  const make=(firstDispatch:boolean)=>stripe({scope,capabilities,credential:{scope,readSecret:()=>"sk_test_synthetic"},
    webhookVersion:scope.apiVersion,readWebhookSecret:()=>"synthetic-signing",
    authorize:request=>({request,deadlineMs:Date.now()+10000,firstDispatch})});
  let readStatus="succeeded", returned:string|null=null;
  const fetch=vi.fn<typeof globalThis.fetch>(async(_url,init)=>Response.json({id:"re_synthetic",object:"refund",created:1700000000,
    failure_balance_transaction:returned,currency:"usd",amount:60,status:init?.method==="POST"?"pending":readStatus,charge:"ch_synthetic",payment_intent:"pi_synthetic",
    metadata:{reference:r.provider_ref,operation_id:r.id}}));
  vi.stubGlobal("fetch",fetch);
  try {
    const resolve=async()=>({apiVersion:scope.apiVersion,region:"US",method:"card" as const,connect:async()=>make(true)});
    expect(await dispatchRefund(db,f,r.id,resolve)).toMatchObject({status:"processing",remote_id:"re_synthetic"});
    await h.client.query(`update ${schema}.refunds set lease_until=clock_timestamp()-interval '1 second' where id=$1`,[r.id]);
    await dispatchRefund(db,f,r.id,resolve);
    expect(await createRefundCoordinator(db,async()=>({...make(false),region:"US",method:"card"})).observe(f,r.id,
      {deadline:Date.now()+10000,reserveMs:1000})).toBe("applied");
    expect((await rows(f.paymentId))[0].status).toBe("succeeded");
    expect(fetch.mock.calls.map(call=>call[1]?.method)).toEqual(["POST","GET"]);
    expect(String(fetch.mock.calls[1]![0]).endsWith("/v1/refunds/re_synthetic")).toBe(true);
    expect(new Headers(fetch.mock.calls[0]![1]?.headers).get("Idempotency-Key")).toBe(r.provider_ref);
    // A generic failure alone cannot overturn a confirmed refund.
    readStatus="failed";
    await h.client.query(`update ${schema}.refunds set lease_until=clock_timestamp()-interval '1 second' where id=$1`,[r.id]);
    await h.client.query(`update ${schema}.job_leases set started_at=clock_timestamp()-interval '5 seconds' where project_id=$1`,[projectId]);
    expect(await createRefundCoordinator(db,async()=>({...make(false),region:"US",method:"card"})).observe(f,r.id,
      {deadline:Date.now()+10000,reserveMs:1000})).toBe("review");
    expect((await rows(f.paymentId))[0].status).toBe("succeeded");
    expect((await h.client.query(`select id from ${schema}.payment_events where refund_id=$1 and kind='refund_reversal_correction'`,[r.id])).rowCount).toBe(0);
    returned="txn_returned";
    for(let pass=0;pass<2;pass++){
      await h.client.query(`update ${schema}.refunds set lease_until=clock_timestamp()-interval '1 second' where id=$1`,[r.id]);
      await h.client.query(`update ${schema}.job_leases set started_at=clock_timestamp()-interval '5 seconds' where project_id=$1`,[projectId]);
      expect(await createRefundCoordinator(db,async()=>({...make(false),region:"US",method:"card"})).observe(f,r.id,
        {deadline:Date.now()+10000,reserveMs:1000})).toBe("applied");
      expect((await rows(f.paymentId))[0].status).toBe("reversed");
      expect((await h.client.query(`select id from ${schema}.payment_events where refund_id=$1 and kind='refund_reversal_correction'`,[r.id])).rowCount).toBe(1);
      expect(fetch.mock.calls.filter(call=>call[1]?.method==="POST")).toHaveLength(1);
    }
  } finally {vi.unstubAllGlobals();}
});

test("T12: ambiguous Flutterwave dispatch never retries or reads by charge alone",async()=>{
  const {createRefundCoordinator}=await import("../../src/orchestration/reconciliation/refund");
  const {flutterwave}=await import("../../src/infra/providers/flutterwave");
  const {createCanonicalMoney}=await import("../../src/foundation/money");
  const f=await fixture("flutterwave","123","44",{},"50000",undefined,"NGN");
  const r=await transact(tx=>reserveRefund(tx,{...f,amountMinor:10000n}));
  const send=vi.fn<typeof globalThis.fetch>(async()=>{throw Error("synthetic accepted without individual ID");});
  const resolve=async (terms:import("../../src/domain/refunds").RefundDispatchTerms)=>({
    apiVersion:"v3",region:"NG",method:"card" as const,
    connect:async (request:import("../../src/infra/providers/contract").RequestFor<"createRefund">)=>{
      const scope={provider:terms.binding.provider,merchantRef:terms.binding.merchantRef,environment:terms.binding.environment,apiVersion:"v3"};
      return flutterwave({credential:{scope,readSecret:()=>"FLWSECK_TEST-synthetic"},accountId:"123",startsEnabled:true,
        capabilities:[{operation:"createRefund",region:"NG",method:"card",currency:"NGN",minMinor:10000n,maxMinor:50000n,apiVersion:"v3",
          endpoints:[{method:"POST",path:"/v3/transactions/:id/refund"}]}],
        bindings:[{request,dispatch:"fresh",originalFlwRef:"FLW-synthetic",originalChargeAmount:createCanonicalMoney(50000n,"NGN")}],
        webhook:{version:"v3",readSecret:()=>"synthetic-webhook"},deadlineMs:()=>Date.now()+10000,testFetch:send});
    }
  });
  await dispatchRefund(db,f,r.id,resolve);
  await h.client.query(`update ${schema}.refunds set lease_until=clock_timestamp()-interval '1 second' where id=$1`,[r.id]);
  await dispatchRefund(db,f,r.id,resolve);
  const reader=vi.fn(async()=>{throw Error("No individual refund ID");});
  expect(await createRefundCoordinator(db,reader).observe(f,r.id,{deadline:Date.now()+10000,reserveMs:1000})).toBe("review");
  expect(send).toHaveBeenCalledTimes(1);
  expect(reader).not.toHaveBeenCalled();
  expect((await rows(f.paymentId))[0]).toMatchObject({status:"sending",amount_minor:"10000"});
  await expect(transact(tx=>reserveRefund(tx,{...f,businessKey:id(),amountMinor:1n}))).rejects.toMatchObject({code:"VALIDATION_ERROR"});
});

test.each(["normal","future","legacy_future","late","partial"] as const)(
  "Correction 02: reversal preserves capture-specific access denial (%s)",async scenario=>{
  const f=await fixture(),other=await fixture("stripe","123",id(),{},"100",f.customerId);
  const now=new Date(),future=new Date(now.getTime()+86400000),past=new Date(now.getTime()-86400000);
  const grantId=id(),otherGrant=id(),previouslyRevoked=id(),subscriptionId=id();
  for(const p of [f,other]){
    const payment=(await h.client.query(`select order_id from ${schema}.payments where id=$1`,[p.paymentId])).rows[0];
    const common={project_id:projectId,environment:"test",customer_id:p.customerId,payment_id:p.paymentId};
    const receipt=id();
    await insert(h.client,schema,"purchase_receipts",{...common,id:receipt,order_id:payment.order_id,issued_at:now});
    await insert(h.client,schema,"entitlement_grants",{...common,id:p===f?grantId:otherGrant,
      receipt_id:receipt,feature_key:"owned",valid_from:now,
      revoked_at:p===f && ["future","legacy_future","partial"].includes(scenario)?future:null});
    if(p===f) await insert(h.client,schema,"entitlement_grants",{...common,id:previouslyRevoked,receipt_id:receipt,
      feature_key:"previously-revoked",valid_from:past,revoked_at:past});
  }
  // Independent credit and subscription sources must remain untouched by a purchase correction.
  await transact(tx=>grant(tx,{...f,groupId:id(),reason:"synthetic"},7n));
  await insert(h.client,schema,"subscriptions",{id:subscriptionId,project_id:projectId,environment:"test",
    customer_id:f.customerId,plan_key:"synthetic-trial",trial_terms:JSON.stringify({features:["owned"]}),
    trial_start:now,trial_end:future,auto_renew:false,state:"trialing"});
  const grants=async()=>(await h.client.query<{id:string;revoked_at:Date|null}>(`select id,revoked_at from ${schema}.entitlement_grants
    where customer_id=$1 order by id`,[f.customerId])).rows;
  const subscription=async()=>(await h.client.query(`select * from ${schema}.subscriptions where id=$1`,[subscriptionId])).rows[0];
  const originalGrants=await grants(),originalSubscription=await subscription();
  const amount=scenario==="partial"?40n:100n;
  const r=await transact(tx=>reserveRefund(tx,{...f,amountMinor:amount,reason:"returned"}));
  const claim=await transact(tx=>claimRefund(tx,f,r.id));
  const facts={accountId:r.account_id,captureId:claim.captureId,reference:r.provider_ref,amountMinor:amount,
    currency:r.currency,remoteId:"re_"+r.id,actorRef:f.actorRef};
  async function nextRead(){
    await h.client.query(`update ${schema}.refunds set lease_until=clock_timestamp()-interval '1 second' where id=$1`,[r.id]);
    return transact(tx=>claimRefund(tx,f,r.id,"observe"));
  }
  if(scenario==="late") await transact(tx=>observeRefund(tx,f,r.id,{...claim.lease!,...facts,factKey:id(),outcome:"failed"}));
  const current=scenario==="late"?await nextRead():claim;
  expect(await transact(tx=>observeRefund(tx,f,r.id,{...current.lease!,...facts,factKey:id(),outcome:"succeeded"})))
    .toBe(scenario==="late"?"review":"applied");
  expect((await rows(f.paymentId))[0].status).toBe("succeeded");
  expect((await correctionSnapshot(f)).payments[0].refund_status).toBe(scenario==="partial"?"partial":"full");
  if(scenario==="future") expect((await grants()).find(g=>g.id===grantId)!.revoked_at!.getTime()).toBeLessThan(future.getTime());
  if(scenario==="legacy_future") {
    // Model a previously full row written before this correction: access is denied by the
    // payment projection but the grant's scheduled revocation has not become effective.
    await h.client.query(`update ${schema}.entitlement_grants set revoked_at=$2 where id=$1`,[grantId,future]);
  }
  const read=await nextRead();
  const evidence={...read.lease!,...facts,factKey:id(),outcome:"reversed" as const};
  const before=await correctionSnapshot(f),beforeGrants=await grants();
  let uncommittedRevocation:Date|null|undefined,rollbackReached=false;
  await expect(transact(async tx=>{
    expect(await recordRefundReversal(tx,f,r.id,evidence)).toBe("applied");
    const revoked=await tx.db.selectFrom("entitlement_grants").select("revoked_at").where("id","=",grantId).executeTakeFirstOrThrow();
    uncommittedRevocation=revoked.revoked_at;
    rollbackReached=true;
    throw new RooqxError("VALIDATION_ERROR");
  })).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  expect(rollbackReached).toBe(true);
  if(scenario!=="partial") expect(uncommittedRevocation!.getTime()).toBeLessThan(future.getTime());
  else expect(uncommittedRevocation).toEqual(future);
  expect(await correctionSnapshot(f)).toEqual(before);
  expect(await grants()).toEqual(beforeGrants);
  expect(await transact(tx=>recordRefundReversal(tx,f,r.id,evidence))).toBe("applied");
  const corrected=await correctionSnapshot(f),afterGrants=await grants(),target=afterGrants.find(g=>g.id===grantId)!;
  expect(corrected.payments[0].refund_status).toBe("none");
  expect(corrected.refunds[0].status).toBe("reversed");
  expect(corrected.events.filter((event:{kind:string})=>event.kind==="refund_reversal_correction")).toHaveLength(1);
  expect(corrected.lots).toEqual(before.lots);
  expect(corrected.ledger).toEqual(before.ledger);
  expect(corrected.assessments).toEqual(before.assessments);
  expect(await subscription()).toEqual(originalSubscription);
  expect(afterGrants.filter(g=>g.id!==grantId)).toEqual(originalGrants.filter(g=>g.id!==grantId));
  if(scenario==="partial") expect(afterGrants).toEqual(originalGrants);
  else {
    const actualTime=(await h.client.query<{now:Date}>("select clock_timestamp() as now")).rows[0]!.now;
    expect(target.revoked_at).toBeInstanceOf(Date);
    expect(target.revoked_at!.getTime()).toBeLessThanOrEqual(actualTime.getTime());
    if(scenario==="normal" || scenario==="future") expect(afterGrants).toEqual(beforeGrants);
  }
  expect(await transact(tx=>recordRefundReversal(tx,f,r.id,evidence))).toBe("replayed");
  expect(await correctionSnapshot(f)).toEqual(corrected);
  expect(await grants()).toEqual(afterGrants);
});

const original={region:"US",method:"card",apiVersion:"2025-03-31.basil"} as const;
test.each([{region:"GB"},{method:"bank_transfer" as const},{apiVersion:"vNext"}])("route drift %j blocks first send and fresh recovery",async change=>{
  const {createRefundCoordinator}=await import("../../src/orchestration/reconciliation/refund");
  const f=await purchased(true,100n,100n,"method" in change), r=await transact(tx=>reserveRefund(tx,{...f,amountMinor:40n}));
  const connect=vi.fn(async()=>{throw new Error("unexpected connection");});
  const changed={...original,...change};
  const resolve=vi.fn(async()=>({...changed,connect}));
  await dispatchRefund(db,f,r.id,resolve);
  expect(resolve).toHaveBeenCalledWith(expect.objectContaining({route:original}));
  expect(connect).not.toHaveBeenCalled();
  const facts=await h.client.query(`select facts from ${schema}.payment_events where payment_id=$1 and kind='payment_route'`,[f.paymentId]);
  expect(facts.rows).toMatchObject([{facts:{route:original}}]);
  await expect(h.client.query(`update ${schema}.payment_events set facts='{}' where payment_id=$1 and kind='payment_route'`,[f.paymentId])).rejects.toThrow();
  const getRefund=vi.fn(async()=>{throw Error("unexpected read");});
  const merchantRef=id();
  const sent=await fixture("paystack",merchantRef,"12345");
  const rr=await transact(tx=>reserveRefund(tx,{...sent,amountMinor:40n}));
  await transact(tx=>claimRefund(tx,sent,rr.id));
  await h.client.query(`update ${schema}.refunds set lease_until=clock_timestamp()-interval '1 second' where id=$1`,[rr.id]);
  const saved={region:"NG",method:"card",apiVersion:API_VERSION} as const;
  const resolver=vi.fn(async()=>({...saved,...change,scope:{provider:"paystack" as const,merchantRef,
    environment:"test" as const,apiVersion:change.apiVersion??API_VERSION},getRefund}));
  expect(await createRefundCoordinator(db,resolver).observe(sent,rr.id,{deadline:Date.now()+10000,reserveMs:1000})).toBe("review");
  expect(resolver).toHaveBeenCalledOnce();
  expect(getRefund).not.toHaveBeenCalled();
  expect((await rows(sent.paymentId))[0].last_error_code).toBe("verification_required");
});
test("missing original route keeps principal held for review without invoking a resolver",async()=>{
  const {createRefundCoordinator}=await import("../../src/orchestration/reconciliation/refund");
  const f=await fixture("paystack","148","12346",{},"100",undefined,"USD",true);
  const r=await transact(tx=>reserveRefund(tx,f));
  const resolve=vi.fn(async()=>{throw Error("no route");});
  expect(await dispatchRefund(db,f,r.id,resolve)).toMatchObject({status:"pending",sent_at:null});
  expect(await createRefundCoordinator(db,resolve).observe(f,r.id,{deadline:Date.now()+10000,reserveMs:1000})).toBe("review");
  expect(resolve).not.toHaveBeenCalled();
  expect((await h.client.query(`select id from ${schema}.adjustment_cases where payment_id=$1 and state='open'`,[f.paymentId])).rowCount).toBe(1);
  await expect(transact(tx=>reserveRefund(tx,{...f,businessKey:id()}))).rejects.toThrow();
});
