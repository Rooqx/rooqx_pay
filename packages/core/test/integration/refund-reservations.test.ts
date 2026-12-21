import { Pool } from "pg";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { parseConfig } from "../../src/foundation/config";
import { RooqxError } from "../../src/foundation/errors";
import { createDatabaseClientFromConfig, type DatabaseClient, type PgPoolLike, type PgQueryConfig } from "../../src/infra/database/client";
import { runTransaction } from "../../src/infra/database/transaction";
import type { DatabaseSchema } from "../../src/infra/database/schema";
import { generateUuidV7 as id } from "../../src/infra/database/uuid";
import { reserveRefund, claimRefund, observeRefund, type RefundTx, type RefundRequest } from "../../src/domain/refunds";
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
async function fixture(provider:"stripe"|"paystack"|"flutterwave" = "stripe", merchantRef="123", captureId=id()):Promise<RefundRequest> {
  const customerId=id(), accountId=id(), orderId=id(), revisionId=id(), sessionId=id(), attemptId=id(), paymentId=id();
  const scope={project_id:projectId,environment:"test"};
  const owned={...scope,customer_id:customerId};
  const now=new Date();
  for(const [table,row] of [
    ["customers",{id:customerId,...scope,external_id:id()}],
    ["merchant_provider_accounts",{id:accountId,...scope,provider,merchant_ref:provider==="paystack"?merchantRef:id(),verified_at:now}],
    ["orders",{id:orderId,...owned,external_ref:id()}],
    ["order_revisions",{id:revisionId,...owned,order_id:orderId,revision:1,mode:"payment",amount_minor:"100",currency:"USD",terms:"{}",terms_hash:"synthetic"}],
    ["checkout_sessions",{id:sessionId,...owned,order_id:orderId,revision_id:revisionId,state:"completed",expires_at:now}],
    ["provider_transactions",{id:attemptId,...owned,order_id:orderId,revision_id:revisionId,session_id:sessionId,account_id:accountId,reference:id(),request_hash:"synthetic",state:"succeeded"}],
    ["payments",{id:paymentId,...owned,order_id:orderId,revision_id:revisionId,account_id:accountId,attempt_id:attemptId,amount_minor:"100",currency:"USD",status:"succeeded",capture_id:captureId,captured_at:now,refund_status:"none",dispute_status:"none"}]
  ] as const) await insert(h.client,schema,table,row);
  return {projectId,environment:"test",customerId,paymentId,businessKey:id(),currency:"USD",actorRef:"synthetic-operator",destination:"synthetic-store"};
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
  return (await h.client.query(`select id,amount_minor::text,status,provider_ref from ${schema}.refunds where payment_id=$1 order by id`,[paymentId])).rows;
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

async function purchased(policy:boolean=true,principal=100n,units=100n) {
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
  const start=await transact(tx=>claimCheckout(tx,{...order,sessionId,binding,credentialVersion:1}));
  if(start.kind!=="dispatch") throw Error("Expected purchase dispatch");
  const settled=await transact(tx=>settleObservation(tx,start.claim,{kind:"capture",captureId:id(),capturedAt:new Date(),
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
  const request = {provider:"paystack",merchantRef:"123",environment:"test",apiVersion:"v1",reference:refund.provider_ref,
    operation:"createRefund",region:"NG",method:"card",amount:{kind:"canonical_money",amountMinor:60n,currency:"USD"},
    operationId:refund.id,originalChargeId:claim.captureId,requestDigest:"a".repeat(64)} as const;
  const budget = {integrationId:"123",credentialVersion:1,deadlineMs:Date.now()+10_000};
  const consume = paystackDispatchConsumer(db,binding);
  expect(await consume(request,budget)).toEqual({decision:"denied"});
  await transact(tx => approvePaystackDispatch(tx,binding,request,budget,claim.lease!));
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
    const scope={provider:"paystack" as const,merchantRef:"124",environment:"test" as const,apiVersion:"v1"};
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
  const request={provider:"paystack",merchantRef:"125",environment:"test",apiVersion:"v1",reference:r.provider_ref,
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
