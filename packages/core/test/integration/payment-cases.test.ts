import { Pool } from "pg";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { parseConfig } from "../../src/foundation/config";
import { createDatabaseClientFromConfig, type DatabaseClient } from "../../src/infra/database/client";
import type { DatabaseSchema } from "../../src/infra/database/schema";
import { runTransaction } from "../../src/infra/database/transaction";
import { generateUuidV7 as id } from "../../src/infra/database/uuid";
import { createCaseService, type CaseEvidence, type CaseScope, type CaseResolution } from "../../src/domain/payments/cases";
import { reserveRefund, claimRefund } from "../../src/domain/refunds";
import { createOrder, approveRevision, openCheckout, type CheckoutTx } from "../../src/domain/checkout/orders";
import { claimCheckout } from "../../src/domain/checkout/attempts";
import { resolveCustomer } from "../../src/domain/customers";
import { settleObservation } from "../../src/domain/settlement";
import { grant, spend, balance as getBalance } from "../../src/domain/credits/ledger";
import { setPurchaseHold, balanceAt } from "../../src/domain/credits/purchase";
import { install, provision, roles, insert } from "./initial-schema-fixtures";
import { startPostgres, type PostgresHarness } from "./postgres";

const schema="case_test";
let h:PostgresHarness,pool:Pool,db:DatabaseClient<DatabaseSchema>,projectId:string;
const policy={destination:"synthetic-store",assignee:"synthetic-reviewer"};
beforeAll(async()=>{
  h=await startPostgres();await provision(h);await install(h,schema);
  projectId=(await h.client.query<{id:string}>(`select id from ${schema}.projects`)).rows[0]!.id;
  pool=new Pool({connectionString:h.databaseUrl,max:12,options:`-c role=${roles.runtime}`});
  db=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",database:pool,schema}));
});
afterAll(async()=>{await db?.close();await pool?.end();await h?.stop();});
async function tx<T>(work:(tx:CheckoutTx)=>Promise<T>):Promise<T> {
  const r=await runTransaction(db,work);if(r.status!=="committed") throw r.error;return r.value;
}
const service=()=>createCaseService(db,async()=>true);
async function fixture(mode:"payment"|"credits"="payment",environment:"test"|"live"="test",settle=true,existingCustomer?:{projectId:string;environment:"test"|"live";customerId:string},credit:{principal?:bigint;units?:string;reverseUnits?:boolean}={}) {
  const principal=credit.principal??100n;
  const scope={projectId,environment};const identity={externalId:id()};
  const customer=existingCustomer??await tx(t=>resolveCustomer(t,scope,identity,{scope,identity}));
  const accountId=id(),merchantRef=id();
  await insert(h.client,schema,"merchant_provider_accounts",{id:accountId,project_id:projectId,environment,provider:"stripe",merchant_ref:merchantRef,verified_at:new Date()});
  await insert(h.client,schema,"credential_versions",{id:id(),project_id:projectId,environment,account_id:accountId,purpose:"api",version:1,source:"environment",activated_at:new Date()});
  const orderId=await tx(t=>createOrder(t,customer,id()));const order={...customer,orderId};
  const revisionId=await tx(t=>approveRevision(t,order,{mode,amountMinor:principal,currency:"USD",terms:mode==="credits"?{units:credit.units??"100",...(credit.reverseUnits===undefined?{}:{reverseUnits:credit.reverseUnits})}:{features:["download"]}}));
  const sessionId=await tx(t=>openCheckout(t,order,revisionId,new Date(Date.now()+3600000)));
  const target={...order,sessionId};const binding={...scope,accountId,merchantRef,provider:"stripe" as const};
  const claim=await tx(t=>claimCheckout(t,{...target,binding,credentialVersion:1}));
  if(claim.kind!=="dispatch") throw new Error("Expected fixture dispatch");
  const captureId=id();
  const observation={kind:"capture" as const,captureId,capturedAt:new Date(),binding,customerId:customer.customerId,
    remoteCustomerId:null,reference:claim.reference,revisionId,mode,amountMinor:principal,currency:"USD",factKey:id(),source:"lookup" as const,
    correlationId:id(),generation:claim.claim.generation,route:{region:"US",method:"card" as const,apiVersion:"2025-03-31.basil"}};
  const fullTarget={...target,attemptId:claim.claim.attemptId};
  const result=settle?await tx(t=>settleObservation(t,fullTarget,observation,policy)):
    {paymentId:(await h.client.query<{id:string}>(`select id from ${schema}.payments where attempt_id=$1`,[claim.claim.attemptId])).rows[0]!.id};
  return {...customer,paymentId:result.paymentId,binding,observation,target:fullTarget};
}
type Fixture=Awaited<ReturnType<typeof fixture>>;
const scope=(f:CaseScope):CaseScope=>({projectId:f.projectId,environment:f.environment,customerId:f.customerId,paymentId:f.paymentId});
function evidence(f:Fixture,changes:Partial<CaseEvidence>={}):CaseEvidence {
  return {providerId:id(),revision:"1",kind:"dispute",state:"open",accountId:f.binding.accountId,provider:"stripe",
    merchantRef:f.binding.merchantRef,captureId:f.observation.captureId,amountMinor:40n,currency:"USD",source:"operator",
    evidenceRef:"synthetic-record",verifiedAt:new Date(),assignedTo:"operator",deadline:new Date(Date.now()+100000),
    nextCheck:new Date(Date.now()+10000),actorRef:"reviewer",destination:"synthetic-store",resolution:null,...changes};
}
async function snapshot(f:CaseScope) {
  return {
    payment:(await h.client.query<{status:string;refund_status:string;dispute_status:string}>(`select status,refund_status,dispute_status from ${schema}.payments where id=$1`,[f.paymentId])).rows[0]!,
    refunds:(await h.client.query<{id:string;status:string;amount_minor:string}>(`select id,status,amount_minor::text from ${schema}.refunds where payment_id=$1 order by id`,[f.paymentId])).rows,
    grants:(await h.client.query<{payment_id:string;revoked_at:Date|null}>(`select payment_id,revoked_at from ${schema}.entitlement_grants where customer_id=$1`,[f.customerId])).rows,
    lots:(await h.client.query<{id:string;remaining_units:string;held_at:Date|null}>(`select id,remaining_units::text,held_at from ${schema}.credit_buckets where customer_id=$1 order by id`,[f.customerId])).rows,
    history:(await h.client.query<{kind:string;facts:Record<string,unknown>;case_id:string|null}>(`select kind,facts,case_id from ${schema}.payment_events where payment_id=$1 order by id`,[f.paymentId])).rows
  };
}

test("T24 case replay and overlap retain one case, timeline revisions, owner and response deadline",async()=>{
  const f=await fixture(),s=scope(f),e=evidence(f);const api=service();
  const first=await api.import(s,e);await api.import(s,e);
  await api.import(s,{...e,revision:"2",evidenceRef:"synthetic-new-fact"});
  expect(await api.list(s,new Date(Date.now()+1000000))).toHaveLength(1);
  expect(await api.timeline(s,first.case.id)).toHaveLength(2);
  expect((await api.check(s,first.case.id)).case.deadline).toEqual(e.deadline);
  expect((await snapshot(f)).payment).toEqual({status:"succeeded",refund_status:"none",dispute_status:"open"});
});
test("T24 win releases only related held credit; loss debits once and preserves unrelated grants and paid history",async()=>{
  const f=await fixture("credits"),s=scope(f),api=service();
  await tx(t=>grant(t,{...f,groupId:id(),reason:"unrelated"},50n));
  const e=evidence(f);await api.import(s,e);
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:50n,held:100n});
  await api.import(s,{...e,revision:"2",state:"won",resolution:"provider-win"});
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:150n,held:0n});
  const loss={...e,providerId:id(),state:"lost" as const,amountMinor:100n,resolution:"provider-loss"};
  await api.import(s,loss);await api.import(s,loss);
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:50n,held:0n});
  expect((await snapshot(f)).payment.status).toBe("succeeded");
});
test("T24 a final loss revokes its source grant and late open evidence preserves its resolution",async()=>{
  const f=await fixture(),api=service(),s=scope(f),e=evidence(f,{state:"lost",resolution:"lost"});
  await api.import(s,e);
  expect((await snapshot(f)).grants[0]!.revoked_at).not.toBeNull();
  expect((await snapshot(f)).payment.status).toBe("succeeded");
  await api.import(s,{...e,revision:"2",state:"open",resolution:null});
  expect((await api.list(s))[0]!.state).toBe("lost");
  expect((await api.list(s))[0]!.resolution).toBe("lost");
});
test("T24 identical provider IDs across merchant/environment scopes are independent; cross-scope access is denied",async()=>{
  const a=await fixture(),b=await fixture("payment","live"),api=service(),remote=id();
  await api.import(scope(a),evidence(a,{providerId:remote}));await api.import(scope(b),evidence(b,{providerId:remote}));
  const c=(await api.list(scope(a)))[0]!;
  await expect(api.get(scope(b),c.id)).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  await expect(api.list({...scope(a),customerId:b.customerId})).rejects.toMatchObject({code:"VALIDATION_ERROR"});
});
test("T24 outside refunds count equal partials once and correlate a local refund before importing",async()=>{
  const f=await fixture(),api=service(),s=scope(f);
  const local=await tx(t=>reserveRefund(t,{...s,businessKey:id(),amountMinor:25n,currency:"USD",actorRef:"operator",destination:policy.destination}));
  const e=evidence(f,{kind:"external_refund",providerId:id(),amountMinor:25n,state:"lost",resolution:"confirmed",localRefundId:local.id});
  await api.import(s,e);await api.import(s,e);
  const external={...e};delete external.localRefundId;
  await api.import(s,{...external,providerId:id()});
  expect((await snapshot(f)).refunds.map(r=>r.amount_minor)).toEqual(["25","25"]);
  const rest=await tx(t=>reserveRefund(t,{...s,businessKey:id(),currency:"USD",actorRef:"operator",destination:policy.destination}));
  expect(rest.amount_minor).toBe("50");
});
test("T24 stale workers retain evidence but cannot close a case or move its deadline",async()=>{
  const f=await fixture(),api=service(),s=scope(f),e=evidence(f),c=await api.import(s,e);
  const claim=await api.claim(s,c.case.id);if(claim.kind!=="observe") throw new Error("Expected claim");
  const stale={owner:claim.case.lease_owner!,generation:claim.case.generation};
  await h.client.query(`update ${schema}.adjustment_cases set lease_until=clock_timestamp()-interval '1 second' where id=$1`,[c.case.id]);
  await api.claim(s,c.case.id);
  expect((await api.import(s,{...e,revision:"2",state:"won",resolution:"won",lease:stale})).outcome).toBe("stale");
  expect((await api.get(s,c.case.id)).state).toBe("open");
  expect(await api.timeline(s,c.case.id)).toHaveLength(2);
});
test("T24 conflict, excess principal and reviewed loss correction freeze further automation",async()=>{
  const f=await fixture(),api=service(),s=scope(f),e=evidence(f);
  const c=await api.import(s,e);
  expect((await api.import(s,{...e,amountMinor:41n})).outcome).toBe("conflict");
  expect((await api.get(s,c.case.id)).state).toBe("review");
  const outside=evidence(f,{kind:"external_refund",state:"lost",resolution:"confirmed",amountMinor:101n});
  expect((await api.import(s,outside)).case.state).toBe("review");
  expect((await snapshot(f)).refunds[0]!.amount_minor).toBe("101");
  await expect(tx(t=>reserveRefund(t,{...s,businessKey:id(),currency:"USD",actorRef:"operator",destination:policy.destination}))).rejects.toThrow();
});
test("T24 malformed money, missing evidence and mismatched merchant cannot write",async()=>{
  const f=await fixture(),api=service(),s=scope(f),e=evidence(f);
  for(const change of [{currency:"NGN"},{captureId:id()},{merchantRef:id()},{accountId:id()},{amountMinor:0n},{evidenceRef:""},{source:"webhook"}])
    await expect(api.import(s,{...e,...change} as CaseEvidence)).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  expect(await api.list(s)).toHaveLength(0);
});

test("T18 six-hour outage after local cancellation records every distinct capture as assigned surplus, never fulfillment",async()=>{
  const f=await fixture("payment","test",false);
  await h.client.query(`update ${schema}.orders set cancelled_at=clock_timestamp()-interval '6 hours' where id=$1`,[f.target.orderId]);
  await h.client.query(`update ${schema}.provider_transactions set next_reconcile_at=clock_timestamp()-interval '6 hours' where id=$1`,[f.target.attemptId]);
  const first=await tx(t=>settleObservation(t,f.target,f.observation,policy));
  const second=await tx(t=>settleObservation(t,f.target,{...f.observation,captureId:id(),factKey:id()},policy));
  expect(first.disposition).toBe("surplus");expect(second.disposition).toBe("surplus");
  expect((await tx(t=>settleObservation(t,f.target,f.observation,policy))).paymentId).toBe(first.paymentId);
  await tx(t=>settleObservation(t,f.target,{...f.observation,kind:"failure",factKey:id()},policy));
  const captures=(await h.client.query(`select status from ${schema}.payments where order_id=$1`,[f.target.orderId])).rows;
  expect(captures).toEqual([{status:"succeeded"},{status:"succeeded"}]);
  expect((await h.client.query(`select id from ${schema}.purchase_receipts where order_id=$1`,[f.target.orderId])).rows).toHaveLength(0);
  const cases=(await h.client.query(`select state,assigned_to,resolution from ${schema}.adjustment_cases where customer_id=$1`,[f.customerId])).rows;
  expect(cases).toHaveLength(2);expect(cases.every(c=>c.state==="open" && c.assigned_to===policy.assignee && c.resolution===null)).toBe(true);
});
test("T18 an eligible capture after local expiry fulfills once, a second capture stays surplus, later failure preserves both",async()=>{
  const f=await fixture("payment","test",false);
  await h.client.query(`update ${schema}.checkout_sessions set state='expired',closed_at=clock_timestamp() where id=$1`,[f.target.sessionId]);
  expect((await tx(t=>settleObservation(t,f.target,f.observation,policy))).disposition).toBe("fulfilled");
  expect((await tx(t=>settleObservation(t,f.target,{...f.observation,captureId:id(),factKey:id()},policy))).disposition).toBe("surplus");
  await tx(t=>settleObservation(t,f.target,{...f.observation,kind:"failure",factKey:id()},policy));
  expect((await h.client.query(`select id from ${schema}.purchase_receipts where order_id=$1`,[f.target.orderId])).rows).toHaveLength(1);
  expect((await h.client.query(`select id from ${schema}.payments where order_id=$1 and status='succeeded'`,[f.target.orderId])).rows).toHaveLength(2);
});
async function waitForBlocker(pid:number) {
  const deadline=Date.now()+10000;
  while(Date.now()<deadline) {
    if((await h.client.query("select 1 from pg_stat_activity where $1=any(pg_blocking_pids(pid))",[pid])).rows.length>0) return;
    await new Promise<void>(r=>setImmediate(r));
  }
  throw new Error("Case lock barrier timed out");
}
for(const order of ["local-first","outside-first"] as const) test(`T24 ${order} locks serialize outside principal with a local reservation`,async()=>{
  const f=await fixture(),s=scope(f),api=service(),e=evidence(f,{kind:"external_refund",amountMinor:60n,state:"lost",resolution:"confirmed",reviewed:true});
  const blocker=await pool.connect();let pending:Promise<PromiseSettledResult<unknown>[]>|undefined;
  try {
    await blocker.query("begin");
    await blocker.query(`select id from ${schema}.customers where id=$1 for update`,[f.customerId]);
    const pid=(await blocker.query("select pg_backend_pid() as pid")).rows[0]!.pid;
    const local=()=>tx(t=>reserveRefund(t,{...s,businessKey:id(),amountMinor:60n,currency:"USD",actorRef:"operator",destination:policy.destination}));
    const outside=()=>api.import(s,e);
    const first=(order==="local-first"?local:outside)();
    // Attach rejection handling before releasing either independent transaction.
    const firstSettled=first.then(value=>({status:"fulfilled" as const,value}),reason=>({status:"rejected" as const,reason}));
    await waitForBlocker(pid);
    const second=(order==="local-first"?outside:local)();
    pending=Promise.all([firstSettled,second.then(value=>({status:"fulfilled" as const,value}),reason=>({status:"rejected" as const,reason}))]);
  } finally {await blocker.query("rollback");blocker.release();}
  const outcomes=await pending!;
  const current=await snapshot(f);
  if(order==="local-first") {
    expect(outcomes.every(r=>r.status==="fulfilled")).toBe(true);
    expect(current.refunds).toHaveLength(2);expect((await api.list(s))[0]!.state).toBe("review");
  } else {
    expect(outcomes.filter(r=>r.status==="rejected")).toHaveLength(1);expect(current.refunds).toHaveLength(1);
  }
});
test("T24 open dispute fences a reserved refund dispatcher, and an outside reversal never releases unconfirmed reservations",async()=>{
  const f=await fixture(),s=scope(f),api=service();
  const local=await tx(t=>reserveRefund(t,{...s,businessKey:id(),amountMinor:40n,currency:"USD",actorRef:"operator",destination:policy.destination}));
  await api.import(s,evidence(f));
  expect((await tx(t=>claimRefund(t,s,local.id))).kind).toBe("reconcile");
  const outside=evidence(f,{kind:"external_refund",state:"lost",resolution:"confirmed",amountMinor:20n,reviewed:true});
  await api.import(s,outside);
  await api.import(s,{...outside,revision:"2",state:"won",resolution:"provider-reversed",reviewed:true});
  const current=await snapshot(f);
  expect(current.refunds.find(r=>r.id===local.id)!.status).toBe("pending");
  expect(current.refunds.filter(r=>r.status==="reversed")).toHaveLength(1);
  expect(current.payment.status).toBe("succeeded");
});
test("T24 rollback between case writes leaves no timeline, audit, holds or outbox; retry after interruption succeeds",async()=>{
  const f=await fixture("credits"),s=scope(f),api=service(),e=evidence(f);
  await h.client.query(`create function ${schema}.stop_case() returns trigger language plpgsql as $$begin raise exception 'synthetic interruption'; end;$$`);
  await h.client.query(`create trigger stop_case before insert on ${schema}.payment_events for each row when (NEW.kind='case_transition') execute function ${schema}.stop_case()`);
  try {await expect(api.import(s,e)).rejects.toThrow();} finally {
    await h.client.query(`drop trigger stop_case on ${schema}.payment_events`);
    await h.client.query(`drop function ${schema}.stop_case()`);
  }
  expect(await api.list(s)).toHaveLength(0);
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:100n,held:0n});
  const before=(await h.client.query(`select id from ${schema}.hook_deliveries where envelope->>'paymentId'=$1 and envelope->>'kind'='onPaymentCaseChanged'`,[f.paymentId])).rows;
  expect(before).toHaveLength(0);
  await createCaseService(db,async()=>true).import(s,e);
  expect(await api.list(s)).toHaveLength(1);
});

test("T24 overlapping authoritative reads deduplicate stable provider revisions despite new verification timestamps",async()=>{
  const f=await fixture(),s=scope(f),api=service(),e=evidence(f),c=await api.import(s,e);
  const after={...e,verifiedAt:new Date(),evidenceRef:"synthetic-second-read",source:"lookup" as const};
  expect((await api.import(s,after)).outcome).toBe("replayed");
  expect(await api.timeline(s,c.case.id)).toHaveLength(1);
});
test("T24 earlier refund assessments net against a later loss without double clawback",async()=>{
  const f=await fixture("credits"),s=scope(f),api=service();
  const refund=evidence(f,{kind:"external_refund",state:"lost",resolution:"confirmed",amountMinor:25n});
  await api.import(s,refund);
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:75n,held:0n});
  const loss=evidence(f,{state:"lost",resolution:"lost",amountMinor:75n});
  await api.import(s,loss);await api.import(s,loss);
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:0n,held:0n});
  const assessed=(await snapshot(f)).history.filter(r=>r.kind==="case_loss_assessed");
  expect(assessed).toHaveLength(1);expect(assessed[0]!.facts.increment).toBe("75");
});
test("T24 an assessed loss correction remains assigned across repeated reviewed evidence until its baseline is corrected",async()=>{
  const f=await fixture("credits"),s=scope(f),api=service(),e=evidence(f,{state:"lost",resolution:"lost",amountMinor:100n});
  const c=await api.import(s,e);
  await api.import(s,{...e,revision:"2",state:"won",resolution:"correction",reviewed:true});
  await api.import(s,{...e,revision:"3",state:"won",resolution:"correction",reviewed:true});
  expect((await api.get(s,c.case.id)).state).toBe("review");
  expect((await api.get(s,c.case.id)).resolution).toBeNull();
  expect((await snapshot(f)).history.filter(r=>r.kind==="case_loss_assessed")).toHaveLength(1);
});
test("T24 resolving one dispute cannot release a lot still required by another case",async()=>{
  const f=await fixture("credits"),s=scope(f),api=service(),a=evidence(f),b=evidence(f,{kind:"chargeback"});
  await api.import(s,a);await api.import(s,b);
  await api.import(s,{...a,revision:"2",state:"won",resolution:"won"});
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:0n,held:100n});
  await api.import(s,{...b,revision:"2",state:"won",resolution:"won"});
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:100n,held:0n});
});

test("T18 surplus disposition is an authorized audited local resolution without payment mutation",async()=>{
  const f=await fixture(),s=scope(f),api=service();
  const second=await tx(t=>settleObservation(t,f.target,{...f.observation,captureId:id(),factKey:id()},policy));
  const surplusScope={...s,paymentId:second.paymentId};
  const resolution={revision:"1",disposition:"accepted_no_fulfillment" as const,reason:"reviewed duplicate capture",evidenceRef:"synthetic-review",
    actorRef:"operator",destination:policy.destination};
  await api.resolve(surplusScope,second.caseId!,resolution);
  await api.resolve(surplusScope,second.caseId!,resolution);
  expect((await api.get(surplusScope,second.caseId!)).resolution).toBe("accepted_no_fulfillment");
  expect((await api.timeline(surplusScope,second.caseId!)).filter(r=>r.kind==="case_resolution")).toHaveLength(1);
  expect((await snapshot(surplusScope)).payment.status).toBe("succeeded");
  expect((await h.client.query(`select id from ${schema}.purchase_receipts where order_id=$1`,[f.target.orderId])).rows).toHaveLength(1);
});
test("T24 loss revokes only its purchase and leaves a second same-customer purchase of that feature active",async()=>{
  const f=await fixture(),other=await fixture("payment","test",true,{projectId,environment:"test",customerId:f.customerId});
  await service().import(scope(f),evidence(f,{state:"lost",resolution:"lost"}));
  const rows=(await snapshot(f)).grants;
  expect(rows.find(r=>r.payment_id===f.paymentId)!.revoked_at).not.toBeNull();
  expect(rows.find(r=>r.payment_id===other.paymentId)!.revoked_at).toBeNull();
});
test("T24 spent-unit shortfalls never debit another purchased lot",async()=>{
  const f=await fixture("credits"),s=scope(f);
  await tx(t=>spend(t,{...s,groupId:id(),reason:"usage"},80n));
  await fixture("credits","test",true,{projectId,environment:"test",customerId:f.customerId});
  await service().import(s,evidence(f,{amountMinor:60n,state:"lost",resolution:"lost"}));
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:100n,held:0n});
  const loss=(await snapshot(f)).history.find(r=>r.kind==="case_loss_assessed");
  expect(loss!.facts).toMatchObject({increment:"60",removed:"20",spent:"40",expired:"0"});
});
test("T24 expired loss units are attributed once without a zero posting or spent debt",async()=>{
  const f=await fixture("credits"),s=scope(f),e=evidence(f,{amountMinor:40n,state:"lost",resolution:"lost"});
  await h.client.query(`update ${schema}.credit_buckets set expires_at=clock_timestamp()-interval '1 second' where payment_id=$1`,[f.paymentId]);
  await service().import(s,e);await service().import(s,e);
  const loss=(await snapshot(f)).history.find(r=>r.kind==="case_loss_assessed");
  expect(loss!.facts).toMatchObject({increment:"40",removed:"0",spent:"0",expired:"40"});
  const postings=(await h.client.query(`select delta from ${schema}.credit_ledger_entries where customer_id=$1`,[f.customerId])).rows;
  expect(postings).toHaveLength(1);
});

test("T24 an outside refund assesses held units and a win releases only the remainder",async()=>{
  const f=await fixture("credits"),api=service(),s=scope(f),dispute=evidence(f);
  await api.import(s,dispute);
  const outside=evidence(f,{kind:"external_refund",state:"lost",resolution:"confirmed",amountMinor:25n});
  expect((await api.import(s,outside)).case.state).toBe("lost");
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:0n,held:75n});
  await api.import(s,{...dispute,revision:"2",state:"won",resolution:"won"});
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:75n,held:0n});
  expect((await snapshot(f)).refunds[0]!.status).toBe("succeeded");
  expect((await h.client.query(`select id from ${schema}.refund_assessments where payment_id=$1`,[f.paymentId])).rows).toHaveLength(1);
});

test("T24 a worker that expires while waiting for the purchase lot rolls back every effect",async()=>{
  const f=await fixture("credits"),s=scope(f),api=service(),e=evidence(f),c=await api.import(s,e);
  const claim=await api.claim(s,c.case.id);if(claim.kind!=="observe") throw new Error("Expected claim");
  const due=new Date(Date.now()+2000);
  await h.client.query(`update ${schema}.adjustment_cases set lease_until=$1 where id=$2`,[due,c.case.id]);
  const blocker=await pool.connect();let pending:Promise<unknown>|undefined;
  try {
    await blocker.query("begin");
    await blocker.query(`select id from ${schema}.credit_buckets where payment_id=$1 for update`,[f.paymentId]);
    const pid=(await blocker.query("select pg_backend_pid() as pid")).rows[0]!.pid;
    pending=api.import(s,{...e,revision:"2",state:"won",resolution:"won",lease:{owner:claim.case.lease_owner!,generation:claim.case.generation}});
    const handled=pending.catch(()=>undefined);
    await waitForBlocker(pid);
    while(!(await h.client.query("select clock_timestamp()>$1 as expired",[due])).rows[0]!.expired) await new Promise<void>(r=>setImmediate(r));
    void handled;
  } finally {await blocker.query("rollback");blocker.release();}
  await expect(pending).rejects.toMatchObject({code:"IDEMPOTENCY_IN_PROGRESS"});
  expect((await api.get(s,c.case.id)).state).toBe("open");
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:0n,held:100n});
});

test("T24 excess outside principal on a credit purchase is retained for review instead of failing its import",async()=>{
  const f=await fixture("credits"),s=scope(f),api=service();
  const result=await api.import(s,evidence(f,{kind:"external_refund",state:"lost",resolution:"confirmed",amountMinor:101n}));
  expect(result.case.state).toBe("review");
  expect((await snapshot(f)).refunds[0]!.amount_minor).toBe("101");
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:0n,held:100n});
});


test("T24 case processing never calls a provider mutation or network transport",async()=>{
  const f=await fixture(),s=scope(f),api=service(),fetch=vi.spyOn(globalThis,"fetch");
  try {
    const e=evidence(f),opened=await api.import(s,e);
    await api.check(s,opened.case.id);
    await api.import(s,{...e,revision:"2",state:"won",resolution:"won"});
    await api.import(s,evidence(f,{kind:"external_refund",state:"lost",resolution:"confirmed",amountMinor:25n}));
    expect(fetch).not.toHaveBeenCalled();
  } finally {fetch.mockRestore();}
});
// Correction 01 regressions reproduced on the reviewed submission before owner changes.
test("C01 F1 outside refund during an open credit dispute needs a held-source assessment",async()=>{
  const f=await fixture("credits"),api=service(),s=scope(f);
  await api.import(s,evidence(f));
  await api.import(s,evidence(f,{kind:"external_refund",state:"lost",resolution:"confirmed",amountMinor:25n}));
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:0n,held:75n});
});
test("C01 F1 local refund confirmation during a dispute must not classify held unspent units as spent",async()=>{
  const {observeRefund}=await import("../../src/domain/refunds");
  const f=await fixture("credits"),api=service(),s=scope(f);
  const local=await tx(t=>reserveRefund(t,{...s,businessKey:id(),amountMinor:25n,currency:"USD",actorRef:"operator",destination:policy.destination}));
  await api.import(s,evidence(f));
  const claim=await tx(t=>claimRefund(t,s,local.id,"observe"));
  await tx(t=>observeRefund(t,s,local.id,{...claim.lease!,factKey:id(),outcome:"succeeded",accountId:local.account_id,
    captureId:claim.captureId,reference:local.provider_ref,amountMinor:25n,currency:"USD",remoteId:id(),actorRef:"operator"}));
  const a=(await h.client.query<{removed:string;spent:string}>(`select removed::text,spent::text from ${schema}.refund_assessments where refund_id=$1`,[local.id])).rows[0];
  expect(a).toEqual({removed:"25",spent:"0"});
});

test("C01 LEAD-1 reversal cannot turn a never-sent reservation into reversed",async()=>{
  const f=await fixture(),api=service(),s=scope(f);
  const r=await tx(t=>reserveRefund(t,{...s,businessKey:id(),amountMinor:40n,currency:"USD",actorRef:"operator",destination:policy.destination}));
  await api.import(s,evidence(f,{kind:"external_refund",state:"won",resolution:"returned",localRefundId:r.id,reviewed:true}));
  expect((await snapshot(f)).refunds[0]!.status).toBe("pending");
});
test("C01 LEAD-2 unresolved first loss must not disappear from the capacity check",async()=>{
  const f=await fixture(),api=service(),s=scope(f);
  const a=evidence(f,{state:"lost",amountMinor:60n,resolution:"final loss"});
  await api.import(s,a);
  const correction=await api.import(s,{...a,state:"won",revision:"2",resolution:"corrected"});
  expect(correction.case.state).toBe("review");
  const b=await api.import(s,evidence(f,{state:"lost",amountMinor:60n,resolution:"second loss"}));
  expect(b.case.state).toBe("review");
});
test("C01 LEAD-3 observation cannot silently turn a reversed local refund back to success",async()=>{
  const f=await fixture(),api=service(),s=scope(f);
  const r=await tx(t=>reserveRefund(t,{...s,businessKey:id(),amountMinor:40n,currency:"USD",actorRef:"operator",destination:policy.destination}));
  const {observeRefund,recordRefundReversal}=await import("../../src/domain/refunds");
  const c=await tx(t=>claimRefund(t,s,r.id)),remoteId=id();
  const facts={...c.lease!,factKey:id(),accountId:r.account_id,captureId:c.captureId,reference:r.provider_ref,
    amountMinor:40n,currency:"USD",remoteId,actorRef:"operator"};
  await tx(t=>observeRefund(t,s,r.id,{...facts,outcome:"succeeded"}));
  await h.client.query(`update ${schema}.refunds set lease_until=clock_timestamp()-interval '1 second' where id=$1`,[r.id]);
  const c2=await tx(t=>claimRefund(t,s,r.id,"observe"));
  expect(await tx(t=>recordRefundReversal(t,s,r.id,{...facts,...c2.lease!,factKey:id(),outcome:"reversed"}))).toBe("applied");
  expect((await snapshot(f)).refunds[0]!.status).toBe("reversed");
  await api.import(s,evidence(f,{kind:"external_refund",providerId:remoteId,state:"lost",resolution:"confirmed",source:"lookup"}));
  expect((await snapshot(f)).refunds[0]!.status).toBe("reversed");
});
test("C01 LEAD-4 unknown outside refund above principal must trigger review",async()=>{
  const f=await fixture(),api=service(),s=scope(f);
  const a=await api.import(s,evidence(f,{kind:"external_refund",state:"open",amountMinor:101n}));
  expect(a.case.state).toBe("review");
});
test("C01 LEAD-5 winning a dispute must not release already refunded units",async()=>{
  const {observeRefund}=await import("../../src/domain/refunds");
  const f=await fixture("credits"),s=scope(f),api=service(),e=evidence(f);
  const r=await tx(t=>reserveRefund(t,{...s,businessKey:id(),amountMinor:25n,currency:"USD",actorRef:"operator",destination:policy.destination}));
  const sent=await tx(t=>claimRefund(t,s,r.id));
  expect(sent.kind).toBe("dispatch");
  await api.import(s,e);
  await tx(t=>observeRefund(t,s,r.id,{...sent.lease!,factKey:id(),outcome:"succeeded",accountId:r.account_id,
    captureId:sent.captureId,reference:r.provider_ref,amountMinor:25n,currency:"USD",remoteId:id(),actorRef:"operator"}));
  await api.import(s,{...e,revision:"2",state:"won",resolution:"won"});
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:75n,held:0n});
});

for(const ordering of ["refund-first","win-first"] as const) test(`C01 F1 ${ordering} preserves the same credit remainder`,async()=>{
  const f=await fixture("credits"),s=scope(f),api=service(),dispute=evidence(f);
  const r=await tx(t=>reserveRefund(t,{...s,businessKey:id(),amountMinor:25n,currency:"USD",actorRef:"operator",destination:policy.destination}));
  const sent=await tx(t=>claimRefund(t,s,r.id));
  await api.import(s,dispute);
  const facts={...sent.lease!,factKey:id(),outcome:"succeeded" as const,accountId:r.account_id,captureId:sent.captureId,
    reference:r.provider_ref,amountMinor:25n,currency:"USD",remoteId:id(),actorRef:"operator"};
  const {observeRefund}=await import("../../src/domain/refunds");
  const refund=()=>tx(t=>observeRefund(t,s,r.id,facts));
  const win=()=>api.import(s,{...dispute,revision:"2",state:"won",resolution:"won"});
  if(ordering==="refund-first") {await refund();await win();} else {await win();await refund();}
  await tx(t=>observeRefund(t,s,r.id,facts));
  expect(await tx(t=>getBalance(t,s))).toEqual({available:75n,held:0n,expired:0n});
  const assessments=await h.client.query<{removed:string;spent:string}>(`select removed::text,spent::text from ${schema}.refund_assessments where payment_id=$1`,[f.paymentId]);
  expect(assessments.rows).toEqual([{removed:"25",spent:"0"}]);
});
test("C01 F1 partial refunds during multiple holds remove only the source remainder",async()=>{
  const f=await fixture("credits"),s=scope(f),api=service(),a=evidence(f),b=evidence(f,{kind:"chargeback"});
  await tx(t=>grant(t,{...s,groupId:id(),reason:"unrelated"},50n));
  await api.import(s,a);await api.import(s,b);
  for(let i=0;i<2;i++) {
    const e=evidence(f,{kind:"external_refund",state:"lost",resolution:"confirmed",amountMinor:25n});
    await api.import(s,e);await createCaseService(db,async()=>true).import(s,e);
  }
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:50n,held:50n});
  await api.import(s,{...a,revision:"2",state:"won",resolution:"won"});
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:50n,held:50n});
  await api.import(s,{...b,revision:"2",state:"won",resolution:"won"});
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:100n,held:0n});
});
for(const reverseUnits of [true,false]) test(`C01 F1 held expired units preserve opted-in policy ${reverseUnits}`,async()=>{
  const f=await fixture("credits","test",true,undefined,{reverseUnits}),s=scope(f),api=service();
  await h.client.query(`update ${schema}.credit_buckets set expires_at=clock_timestamp()-interval '1 second' where payment_id=$1`,[f.paymentId]);
  await api.import(s,evidence(f));
  await api.import(s,evidence(f,{kind:"external_refund",state:"lost",resolution:"confirmed",amountMinor:25n}));
  const result=await h.client.query<{removed:string;spent:string;expired:string;target_increment:string}>(`select removed::text,spent::text,expired::text,target_increment::text from ${schema}.refund_assessments where payment_id=$1`,[f.paymentId]);
  expect(result.rows).toEqual([{removed:"0",spent:"0",expired:reverseUnits?"25":"0",target_increment:reverseUnits?"25":"0"}]);
  const postings=await h.client.query(`select id from ${schema}.credit_ledger_entries where customer_id=$1`,[f.customerId]);
  expect(postings.rows).toHaveLength(1);
});
test("C01 F1 held unspent units are removed while earlier usage remains a spent shortfall",async()=>{
  const f=await fixture("credits"),s=scope(f),api=service();
  await tx(t=>spend(t,{...s,groupId:id(),reason:"usage"},80n));
  await api.import(s,evidence(f));
  await api.import(s,evidence(f,{kind:"external_refund",state:"lost",resolution:"confirmed",amountMinor:60n}));
  const a=await h.client.query<{removed:string;spent:string}>(`select removed::text,spent::text from ${schema}.refund_assessments where payment_id=$1`,[f.paymentId]);
  expect(a.rows).toEqual([{removed:"20",spent:"40"}]);
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:0n,held:0n});
});
for(const order of ["spend-first","refund-first"] as const) test(`C01 F1 ${order} concurrent spend cannot consume held refunded units`,async()=>{
  const f=await fixture("credits"),s=scope(f),api=service(),e=evidence(f,{kind:"external_refund",state:"lost",resolution:"confirmed",amountMinor:25n});
  await api.import(s,evidence(f));
  const blocker=await pool.connect();let pending:Promise<unknown[]>|undefined;
  try {
    await blocker.query("begin");await blocker.query(`select id from ${schema}.customers where id=$1 for update`,[f.customerId]);
    const pid=(await blocker.query("select pg_backend_pid() as pid")).rows[0]!.pid;
    const spending=()=>tx(t=>spend(t,{...s,groupId:id(),reason:"concurrent"},1n));
    const refunding=()=>api.import(s,e);
    const first=(order==="spend-first"?spending:refunding)();
    await waitForBlocker(pid);
    pending=Promise.all([first,(order==="spend-first"?refunding:spending)()]);
  } finally {await blocker.query("rollback");blocker.release();}
  const results=await pending!;
  expect(results[order==="spend-first"?0:1]).toMatchObject({status:"insufficient",available:0n});
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:0n,held:75n});
});
test("C01 F1 outside confirmation rollback restores the reservation, assessment, holds and outbox atomically",async()=>{
  const f=await fixture("credits"),s=scope(f),api=service();
  const local=await tx(t=>reserveRefund(t,{...s,businessKey:id(),amountMinor:25n,currency:"USD",actorRef:"operator",destination:policy.destination}));
  await api.import(s,evidence(f));
  const outside=evidence(f,{kind:"external_refund",state:"lost",resolution:"confirmed",amountMinor:25n,localRefundId:local.id});
  const before=(await h.client.query<{n:string}>(`select count(*)::text as n from ${schema}.hook_deliveries`)).rows[0]!.n;
  await h.client.query(`create function ${schema}.stop_confirmation() returns trigger language plpgsql as $$begin raise exception 'synthetic interruption'; end;$$`);
  await h.client.query(`create trigger stop_confirmation before insert on ${schema}.payment_events for each row when (NEW.kind='case_transition') execute function ${schema}.stop_confirmation()`);
  try {await expect(api.import(s,outside)).rejects.toThrow();} finally {
    await h.client.query(`drop trigger stop_confirmation on ${schema}.payment_events`);await h.client.query(`drop function ${schema}.stop_confirmation()`);
  }
  expect((await snapshot(f)).refunds[0]!.status).toBe("pending");
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:0n,held:100n});
  expect((await h.client.query(`select id from ${schema}.refund_assessments where refund_id=$1`,[local.id])).rows).toHaveLength(0);
  expect((await h.client.query<{n:string}>(`select count(*)::text as n from ${schema}.hook_deliveries`)).rows[0]!.n).toBe(before);
  await api.import(s,outside);await api.import(s,outside);
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:0n,held:75n});
});
for(const mode of ["payment","credits"] as const) test(`C01 F3 ${mode} corrections retain last liability and verified outside cash`,async()=>{
  const f=await fixture(mode),s=scope(f),api=service(),loss=evidence(f,{amountMinor:60n,state:"lost",resolution:"lost"});
  await api.import(s,loss);
  const corrected={...loss,revision:"2",state:"won" as const,resolution:"reported return",reviewed:true};
  await api.import(s,corrected);await api.import(s,corrected);
  const outside=evidence(f,{kind:"external_refund",state:"lost",resolution:"confirmed",amountMinor:50n});
  expect((await api.import(s,outside)).case.state).toBe("review");
  expect((await snapshot(f)).refunds).toMatchObject([{status:"succeeded",amount_minor:"50"}]);
  expect((await snapshot(f)).payment.status).toBe("succeeded");
  expect((await api.import(s,evidence(f,{amountMinor:60n,state:"lost",resolution:"second"}))).case.state).toBe("review");
  if(mode==="credits") {
    expect(await tx(t=>getBalance(t,s))).toMatchObject({available:0n,held:40n});
    expect((await snapshot(f)).history.filter(r=>r.kind==="case_loss_assessed")).toHaveLength(1);
  }
});
for(const reverseUnits of [true,false]) test(`C01 F3 refund after prior loss shares cumulative rounding baseline policy ${reverseUnits}`,async()=>{
  const f=await fixture("credits","test",true,undefined,{principal:3n,units:"100",reverseUnits}),s=scope(f),api=service();
  const first=evidence(f,{kind:"external_refund",state:"lost",resolution:"confirmed",amountMinor:1n});
  await api.import(s,first);
  await api.import(s,evidence(f,{amountMinor:1n,state:"lost",resolution:"lost"}));
  await api.import(s,evidence(f,{kind:"external_refund",state:"lost",resolution:"confirmed",amountMinor:1n}));
  const balance=await tx(t=>getBalance(t,s));
  expect(balance).toMatchObject({available:reverseUnits?0n:67n,held:0n});
  const assessments=await h.client.query<{target_increment:string}>(`select target_increment::text from ${schema}.refund_assessments where payment_id=$1 order by id`,[f.paymentId]);
  expect(assessments.rows.map(r=>r.target_increment)).toEqual(reverseUnits?["33","34"]:["0","0"]);
});

test("C01 F2 an exact individual outside reversal retains grant revocation and emits one correction",async()=>{
  const f=await fixture(),s=scope(f),api=service(),e=evidence(f,{kind:"external_refund",amountMinor:100n,state:"lost",resolution:"confirmed"});
  const completed=await api.import(s,e);
  const revoked=(await snapshot(f)).grants[0]!.revoked_at;
  expect(revoked).not.toBeNull();
  const reversal={...e,revision:"2",state:"won" as const,resolution:"verified individual return",reviewed:true};
  await api.import(s,reversal);await api.import(s,reversal);
  expect((await snapshot(f)).refunds[0]!.status).toBe("reversed");
  expect((await snapshot(f)).grants[0]!.revoked_at).toEqual(revoked);
  expect((await api.get(s,completed.case.id)).state).toBe("review");
  const facts=await h.client.query<{n:string}>(`select count(*)::text as n from ${schema}.payment_events where payment_id=$1 and kind='refund_reversal_correction'`,[f.paymentId]);
  expect(facts.rows[0]!.n).toBe("1");
  const audits=await h.client.query<{n:string}>(`select count(*)::text as n from ${schema}.audit_logs where action='refund.reverse' and resource_ref=(select id::text from ${schema}.refunds where payment_id=$1)`,[f.paymentId]);
  expect(audits.rows[0]!.n).toBe("1");
});
test("C01 F2 all supplied local, remote and reference identities must agree before mutation",async()=>{
  const f=await fixture(),s=scope(f),api=service();
  const a=await tx(t=>reserveRefund(t,{...s,businessKey:id(),amountMinor:25n,currency:"USD",actorRef:"operator",destination:policy.destination}));
  const b=await tx(t=>reserveRefund(t,{...s,businessKey:id(),amountMinor:25n,currency:"USD",actorRef:"operator",destination:policy.destination}));
  const e=evidence(f,{kind:"external_refund",state:"lost",resolution:"confirmed",amountMinor:25n,localRefundId:a.id,refundReference:b.provider_ref});
  expect((await api.import(s,e)).case.state).toBe("review");
  expect((await snapshot(f)).refunds).toMatchObject([{status:"pending"},{status:"pending"}]);
  const result=await h.client.query<{generation:string;remote_id:string|null}>(`select generation::text,remote_id from ${schema}.refunds where payment_id=$1`,[f.paymentId]);
  expect(result.rows.every(r=>r.generation==="0" && r.remote_id===null)).toBe(true);
});
test("C01 F2 stale imports cannot finalize a reservation; current verified import fences the old dispatcher",async()=>{
  const {observeRefund}=await import("../../src/domain/refunds");
  const f=await fixture("credits"),s=scope(f),api=service();
  const r=await tx(t=>reserveRefund(t,{...s,businessKey:id(),amountMinor:25n,currency:"USD",actorRef:"operator",destination:policy.destination}));
  const sent=await tx(t=>claimRefund(t,s,r.id));
  const e=evidence(f,{kind:"external_refund",state:"open",amountMinor:25n,localRefundId:r.id});
  const c=await api.import(s,e),first=await api.claim(s,c.case.id);
  if(first.kind!=="observe") throw new Error("Expected observation claim");
  await h.client.query(`update ${schema}.adjustment_cases set lease_until=clock_timestamp()-interval '1 second' where id=$1`,[c.case.id]);
  const second=await api.claim(s,c.case.id);if(second.kind!=="observe") throw new Error("Expected replacement claim");
  const completed={...e,revision:"2",state:"lost" as const,resolution:"confirmed"};
  expect((await api.import(s,{...completed,lease:{owner:first.case.lease_owner!,generation:first.case.generation}})).outcome).toBe("stale");
  expect((await snapshot(f)).refunds[0]!.status).toBe("sending");
  await api.import(s,{...completed,lease:{owner:second.case.lease_owner!,generation:second.case.generation}});
  expect((await snapshot(f)).refunds[0]!.status).toBe("succeeded");
  const old={...sent.lease!,factKey:id(),outcome:"failed" as const,accountId:r.account_id,captureId:sent.captureId,
    reference:r.provider_ref,amountMinor:25n,currency:"USD",remoteId:e.providerId,actorRef:"old-dispatcher"};
  expect(await tx(t=>observeRefund(t,s,r.id,old))).toBe("stale");
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:75n,held:0n});
});
for(const mode of ["payment","credits"] as const) test(`C01 F3 ${mode} an excessive second loss stays effective across subsequent evidence`,async()=>{
  const f=await fixture(mode),s=scope(f),api=service();
  const a=evidence(f,{amountMinor:60n,state:"lost",resolution:"first"});
  await api.import(s,a);await api.import(s,{...a,revision:"2",state:"won",resolution:"unreviewed contradiction"});
  const b=evidence(f,{amountMinor:60n,state:"lost",resolution:"second"});
  expect((await api.import(s,b)).case.state).toBe("review");
  expect((await api.import(s,{...b,revision:"2",state:"won",resolution:"reported recovery",reviewed:true})).case.state).toBe("review");
  expect((await snapshot(f)).history.filter(r=>r.kind==="case_loss_confirmed")).toHaveLength(2);
  expect((await snapshot(f)).payment.status).toBe("succeeded");
  if(mode==="credits") expect((await snapshot(f)).history.filter(r=>r.kind==="case_loss_assessed")).toHaveLength(1);
});
test("C01 F4 excessive open evidence keeps deadline and ownership without inventing a refund",async()=>{
  const f=await fixture(),s=scope(f),api=service(),e=evidence(f,{kind:"external_refund",state:"open",amountMinor:101n});
  const result=await api.import(s,e);
  expect(result.case).toMatchObject({state:"review",assigned_to:e.assignedTo,deadline:e.deadline,resolution:null});
  expect((await snapshot(f)).refunds).toHaveLength(0);
  await expect(tx(t=>reserveRefund(t,{...s,businessKey:id(),amountMinor:1n,currency:"USD",actorRef:"operator",destination:policy.destination}))).rejects.toThrow();
});

for(const order of ["local-first","outside-first"] as const) test(`C01 F1 ${order} confirmations share one held-source baseline`,async()=>{
  const {observeRefund}=await import("../../src/domain/refunds");
  const f=await fixture("credits"),s=scope(f),api=service(),dispute=evidence(f);
  const local=await tx(t=>reserveRefund(t,{...s,businessKey:id(),amountMinor:25n,currency:"USD",actorRef:"operator",destination:policy.destination}));
  const sent=await tx(t=>claimRefund(t,s,local.id));
  await api.import(s,dispute);
  const facts={...sent.lease!,factKey:id(),outcome:"succeeded" as const,accountId:local.account_id,captureId:sent.captureId,
    reference:local.provider_ref,amountMinor:25n,currency:"USD",remoteId:id(),actorRef:"operator"};
  const outside=evidence(f,{kind:"external_refund",state:"lost",resolution:"distinct outside refund",amountMinor:25n,reviewed:true});
  const confirmLocal=()=>tx(t=>observeRefund(t,s,local.id,facts));
  const confirmOutside=()=>api.import(s,outside);
  if(order==="local-first") {await confirmLocal();await confirmOutside();} else {await confirmOutside();await confirmLocal();}
  await confirmOutside();await confirmLocal();
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:0n,held:50n});
  expect((await snapshot(f)).history.filter(r=>r.kind==="credit_release")).toHaveLength(0);
  await api.import(s,{...dispute,revision:"2",state:"won",resolution:"won"});
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:50n,held:0n});
  const assessments=await h.client.query<{removed:string;spent:string}>(`select removed::text,spent::text from ${schema}.refund_assessments where payment_id=$1 order by id`,[f.paymentId]);
  expect(assessments.rows).toEqual([{removed:"25",spent:"0"},{removed:"25",spent:"0"}]);
});

test("C01 F1 legacy held-as-spent assessments cannot be released by a later win",async()=>{
  const f=await fixture("credits"),s=scope(f),api=service(),e=evidence(f);
  const r=await tx(t=>reserveRefund(t,{...s,businessKey:id(),amountMinor:25n,currency:"USD",actorRef:"operator",destination:policy.destination}));
  await api.import(s,e);
  // Reproduce the reviewed writer's persisted result without rewriting protected history.
  await h.client.query(`update ${schema}.refunds set status='succeeded' where id=$1`,[r.id]);
  const lot=(await snapshot(f)).lots[0]!;
  await insert(h.client,schema,"refund_assessments",{id:id(),project_id:projectId,environment:"test",customer_id:f.customerId,
    refund_id:r.id,payment_id:f.paymentId,bucket_id:lot.id,target_increment:"25",removed:"0",spent:"25",expired:"0"});
  const won=await api.import(s,{...e,revision:"2",state:"won",resolution:"won"});
  expect(won.case.state).toBe("review");
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:0n,held:100n});
  expect((await api.timeline(s,won.case.id)).at(-1)!.facts).toMatchObject({state:"won",resultState:"review"});
});

test("C01 F1 loss assessment rechecks source expiry after a real lot-lock wait",async()=>{
  const f=await fixture("credits"),s=scope(f),api=service(),e=evidence(f);
  await api.import(s,e);
  const blocker=await h.connect();let pending:Promise<unknown>|undefined;
  try {
    await blocker.query("begin");
    const expiry=(await blocker.query<{expiry:string}>(`update ${schema}.credit_buckets set expires_at=clock_timestamp()+interval '2 seconds' where payment_id=$1 returning expires_at::text as expiry`,[f.paymentId])).rows[0]!.expiry;
    const pid=(await blocker.query("select pg_backend_pid() as pid")).rows[0].pid;
    pending=api.import(s,{...e,revision:"2",state:"lost",resolution:"lost",amountMinor:e.amountMinor});
    const handled=pending.catch(()=>undefined);
    await waitForBlocker(pid);
    while(!(await h.client.query<{expired:boolean}>("select clock_timestamp()>$1::timestamptz as expired",[expiry])).rows[0]!.expired)
      await new Promise<void>(r=>setImmediate(r));
    await blocker.query("commit");void handled;
  } catch(error) {await blocker.query("rollback");throw error;} finally {await h.close(blocker);}
  await pending;
  const loss=(await snapshot(f)).history.find(r=>r.kind==="case_loss_assessed")!;
  expect(loss.facts).toMatchObject({increment:"40",removed:"0",expired:"40",spent:"0"});
});

test("C02 FOLLOWUP A: reviewed mismatch closed last must not strand a purchase hold",async()=>{
  const f=await fixture("credits"),s=scope(f),api=service(),e=evidence(f);
  await api.import(s,e);
  const mismatch=await tx(t=>settleObservation(t,f.target,{...f.observation,amountMinor:99n,factKey:id()},policy));
  expect(mismatch.disposition).toBe("quarantined");
  expect(mismatch.paymentId).toBe(s.paymentId);
  const caseId=mismatch.caseId!;
  await api.import(s,{...e,revision:"2",state:"won",resolution:"won"});
  await api.resolve(s,caseId,{revision:"1",disposition:"reviewed_no_change",reason:"verified original capture",evidenceRef:"synthetic-review",
    actorRef:"operator",destination:policy.destination});
  expect((await api.list(s)).filter(c=>c.resolution===null)).toHaveLength(0);
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:100n,held:0n});
});
test("C02 FOLLOWUP B: unsafe legacy assessment preserves new verified loss for review",async()=>{
  const f=await fixture("credits"),s=scope(f),api=service(),e=evidence(f);
  const r=await tx(t=>reserveRefund(t,{...s,businessKey:id(),amountMinor:25n,currency:"USD",actorRef:"operator",destination:policy.destination}));
  await api.import(s,e);
  // Reproduce the reviewed writer's persisted result without rewriting protected history.
  await h.client.query(`update ${schema}.refunds set status='succeeded' where id=$1`,[r.id]);
  const lot=(await snapshot(f)).lots[0]!;
  await insert(h.client,schema,"refund_assessments",{id:id(),project_id:projectId,environment:"test",customer_id:f.customerId,
    refund_id:r.id,payment_id:f.paymentId,bucket_id:lot.id,target_increment:"25",removed:"0",spent:"25",expired:"0"});
  const lost=await api.import(s,{...e,revision:"2",state:"lost",resolution:"provider-loss"});
  const history=(await snapshot(f)).history;
  expect(history.filter(r=>r.kind==="case_loss_confirmed")).toHaveLength(1);
  expect(lost.case.state).toBe("review");
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:0n,held:100n});
  expect((await api.timeline(s,lost.case.id)).at(-1)!.facts).toMatchObject({state:"lost",resultState:"review"});
});

test("C02 FOLLOWUP C: a second dispute must not allow unsafe legacy balances to be debited",async()=>{
  const f=await fixture("credits"),s=scope(f),api=service(),e=evidence(f);
  const r=await tx(t=>reserveRefund(t,{...s,businessKey:id(),amountMinor:25n,currency:"USD",actorRef:"operator",destination:policy.destination}));
  await api.import(s,e);
  // Reproduce the reviewed writer's persisted result without rewriting protected history.
  await h.client.query(`update ${schema}.refunds set status='succeeded' where id=$1`,[r.id]);
  const lot=(await snapshot(f)).lots[0]!;
  await insert(h.client,schema,"refund_assessments",{id:id(),project_id:projectId,environment:"test",customer_id:f.customerId,
    refund_id:r.id,payment_id:f.paymentId,bucket_id:lot.id,target_increment:"25",removed:"0",spent:"25",expired:"0"});
  await api.import(s,evidence(f,{amountMinor:5n}));
  const lost=await api.import(s,{...e,revision:"2",state:"lost",resolution:"provider-loss"});
  expect((await snapshot(f)).history.filter(r=>r.kind==="case_loss_assessed")).toHaveLength(0);
  expect(lost.case.state).toBe("review");
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:0n,held:100n});
  expect((await api.timeline(s,lost.case.id)).at(-1)!.facts).toMatchObject({state:"lost",resultState:"review"});
});


const mismatchResolution=(revision="1"):CaseResolution=>({revision,disposition:"reviewed_no_change",reason:"verified original capture",
  evidenceRef:"synthetic-review",actorRef:"operator",destination:policy.destination});
async function disputedMismatch() {
  const f=await fixture("credits"),s=scope(f),api=service(),e=evidence(f);
  const dispute=await api.import(s,e);
  const mismatch=await tx(t=>settleObservation(t,f.target,{...f.observation,amountMinor:99n,factKey:id()},policy));
  expect(mismatch).toMatchObject({disposition:"quarantined",paymentId:s.paymentId});
  if(!mismatch.caseId) throw new Error("Expected mismatch review case");
  return {f,s,api,e,disputeId:dispute.case.id,mismatchId:mismatch.caseId};
}
async function releases(s:CaseScope):Promise<number> {
  const result=await h.client.query<{n:string}>(`select count(*)::text as n from ${schema}.payment_events where payment_id=$1 and kind='credit_release'`,[s.paymentId]);
  return Number(result.rows[0]!.n);
}
async function historicalInstant():Promise<Date> {
  const at=(await h.client.query<{at:string}>("select (date_trunc('milliseconds',clock_timestamp())+interval '1 millisecond')::text as at")).rows[0]!.at;
  while(!(await h.client.query<{ready:boolean}>("select clock_timestamp()>=$1::timestamptz as ready",[at])).rows[0]!.ready)
    await new Promise<void>(r=>setImmediate(r));
  return new Date(at);
}
for(const order of ["mismatch-last","dispute-last"] as const) test(`C02 A ${order} releases once and preserves historical balances and another purchase`,async()=>{
  const {f,s,api,e,mismatchId}=await disputedMismatch();
  const other=await fixture("credits","test",true,{projectId,environment:"test",customerId:f.customerId});
  const heldAt=await historicalInstant();
  const win=()=>api.import(s,{...e,revision:"2",state:"won",resolution:"won"});
  const resolve=()=>api.resolve(s,mismatchId,mismatchResolution("2"));
  if(order==="mismatch-last") {await win();expect(await releases(s)).toBe(0);await resolve();}
  else {await resolve();expect(await releases(s)).toBe(0);await win();}
  const releasedAt=await historicalInstant();
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:200n,held:0n});
  expect(await tx(t=>balanceAt(t,s,heldAt))).toMatchObject({available:100n,held:100n});
  expect(await tx(t=>balanceAt(t,s,releasedAt))).toMatchObject({available:200n,held:0n});
  const restart=createCaseService(db,async()=>true);
  await restart.resolve(s,mismatchId,mismatchResolution("2"));
  await restart.resolve(s,mismatchId,mismatchResolution("1"));
  expect(await releases(s)).toBe(1);
  expect((await restart.get(s,mismatchId)).resolution).toBe("reviewed_no_change");
  expect((await snapshot(other)).lots.find(l=>l.held_at!==null)).toBeUndefined();
  expect((await snapshot(s)).lots.every(l=>l.remaining_units==="100")).toBe(true);
});
test("C02 A a further open case survives old exact and stale resolution replays",async()=>{
  const {s,api,e,mismatchId}=await disputedMismatch();
  await api.import(s,{...e,revision:"2",state:"won",resolution:"won"});
  await api.resolve(s,mismatchId,mismatchResolution("2"));
  expect(await releases(s)).toBe(1);
  const further={...e,providerId:id()};
  await api.import(s,further);
  await api.resolve(s,mismatchId,mismatchResolution("2"));
  await api.resolve(s,mismatchId,mismatchResolution("1"));
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:0n,held:100n});
  expect(await releases(s)).toBe(1);
  await api.import(s,{...further,revision:"2",state:"won",resolution:"won"});
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:100n,held:0n});
  expect(await releases(s)).toBe(2);
});
for(const position of ["before-case","after-case"] as const) test(`C02 A ${position} operator holds remain under their original owner`,async()=>{
  const f=await fixture("credits"),s=scope(f),api=service(),e=evidence(f);
  const external=()=>tx(t=>setPurchaseHold(t,{...s,groupId:id(),reason:"operator-review"},s.paymentId,true));
  if(position==="before-case") await external();
  await api.import(s,e);
  if(position==="after-case") await external();
  const mismatch=await tx(t=>settleObservation(t,f.target,{...f.observation,amountMinor:99n,factKey:id()},policy));
  await api.import(s,{...e,revision:"2",state:"won",resolution:"won"});
  await api.resolve(s,mismatch.caseId!,mismatchResolution());
  expect((await api.list(s)).every(c=>c.resolution!==null)).toBe(true);
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:0n,held:100n});
  expect(await releases(s)).toBe(0);
  const holdEvents=(await snapshot(s)).history.filter(r=>r.kind==="credit_hold");
  expect(holdEvents.at(-1)!.facts.reason).toBe("operator-review");
});
test("C02 A an unrecorded newer hold cannot be cleared using an older case anchor",async()=>{
  const {s,api,e,mismatchId}=await disputedMismatch();
  await h.client.query(`update ${schema}.credit_buckets set held_at=clock_timestamp() where payment_id=$1`,[s.paymentId]);
  await api.import(s,{...e,revision:"2",state:"won",resolution:"won"});
  await api.resolve(s,mismatchId,mismatchResolution());
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:0n,held:100n});
  expect(await releases(s)).toBe(0);
});
test("C02 A resolving a mismatch without a hold emits no release event",async()=>{
  const f=await fixture("credits"),s=scope(f),api=service();
  const mismatch=await tx(t=>settleObservation(t,f.target,{...f.observation,amountMinor:99n,factKey:id()},policy));
  await api.resolve(s,mismatch.caseId!,mismatchResolution());
  await api.resolve(s,mismatch.caseId!,mismatchResolution("2"));
  expect(await releases(s)).toBe(0);
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:100n,held:0n});
});
test("C02 A resolution rollback restores case, hold, history, audit and outbox before a safe retry",async()=>{
  const {s,api,e,mismatchId}=await disputedMismatch();
  await api.import(s,{...e,revision:"2",state:"won",resolution:"won"});
  const before=(await h.client.query<{n:string}>(`select count(*)::text as n from ${schema}.hook_deliveries`)).rows[0]!.n;
  await h.client.query(`create function ${schema}.interrupt_resolution() returns trigger language plpgsql as $$begin raise exception 'synthetic interruption'; end;$$`);
  await h.client.query(`create trigger interrupt_resolution before insert on ${schema}.payment_events for each row when (NEW.kind='case_resolution') execute function ${schema}.interrupt_resolution()`);
  try {await expect(api.resolve(s,mismatchId,mismatchResolution())).rejects.toThrow();} finally {
    await h.client.query(`drop trigger interrupt_resolution on ${schema}.payment_events`);await h.client.query(`drop function ${schema}.interrupt_resolution()`);
  }
  expect((await api.get(s,mismatchId)).resolution).toBeNull();
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:0n,held:100n});
  expect(await releases(s)).toBe(0);
  expect((await api.timeline(s,mismatchId)).filter(e=>e.kind==="case_resolution")).toHaveLength(0);
  expect((await h.client.query<{n:string}>(`select count(*)::text as n from ${schema}.audit_logs where resource_ref=$1 and action='case.resolve'`,[mismatchId])).rows[0]!.n).toBe("0");
  expect((await h.client.query<{n:string}>(`select count(*)::text as n from ${schema}.hook_deliveries`)).rows[0]!.n).toBe(before);
  await createCaseService(db,async()=>true).resolve(s,mismatchId,mismatchResolution());
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:100n,held:0n});
  expect(await releases(s)).toBe(1);
});
for(const order of ["resolve-first","spend-first"] as const) test(`C02 A ${order} concurrent spend observes the committed hold decision`,async()=>{
  const {s,api,e,mismatchId}=await disputedMismatch();
  await api.import(s,{...e,revision:"2",state:"won",resolution:"won"});
  const blocker=await pool.connect();let pending:Promise<unknown[]>|undefined;
  try {
    await blocker.query("begin");await blocker.query(`select id from ${schema}.customers where id=$1 for update`,[s.customerId]);
    const pid=(await blocker.query("select pg_backend_pid() as pid")).rows[0].pid;
    const resolving=()=>api.resolve(s,mismatchId,mismatchResolution());
    const spending=()=>tx(t=>spend(t,{...s,groupId:id(),reason:"concurrent"},50n));
    const first=(order==="resolve-first"?resolving:spending)();void first.catch(()=>undefined);
    await waitForBlocker(pid);pending=Promise.all([first,(order==="resolve-first"?spending:resolving)()]);
  } finally {await blocker.query("rollback");blocker.release();}
  const results=await pending!;
  expect(results[order==="resolve-first"?1:0]).toMatchObject({status:order==="resolve-first"?"applied":"insufficient"});
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:order==="resolve-first"?50n:100n,held:0n});
  expect(await releases(s)).toBe(1);
});

test("C02 A repeated historical case hold facts still match their original ownership anchor",async()=>{
  const {s,api,e,mismatchId}=await disputedMismatch();
  const heldAt=(await snapshot(s)).lots[0]!.held_at;
  await tx(t=>setPurchaseHold(t,{...s,groupId:id(),reason:"payment-case"},s.paymentId,true));
  expect((await snapshot(s)).lots[0]!.held_at).toEqual(heldAt);
  await api.import(s,{...e,revision:"2",state:"won",resolution:"won"});
  await api.resolve(s,mismatchId,mismatchResolution());
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:100n,held:0n});
  expect(await releases(s)).toBe(1);
});
test("C02 A the final case closing after expiry does not restore expired units",async()=>{
  const {s,api,e,mismatchId}=await disputedMismatch();
  await h.client.query(`update ${schema}.credit_buckets set expires_at=clock_timestamp() where payment_id=$1`,[s.paymentId]);
  await api.import(s,{...e,revision:"2",state:"won",resolution:"won"});
  await api.resolve(s,mismatchId,mismatchResolution());
  expect(await tx(t=>getBalance(t,s))).toEqual({available:0n,held:0n,expired:100n});
  expect((await snapshot(s)).lots[0]!.remaining_units).toBe("100");
});
async function legacyHeldPurchase(expired=false) {
  const f=await fixture("credits"),s=scope(f),api=service(),e=evidence(f);
  const refund=await tx(t=>reserveRefund(t,{...s,businessKey:id(),amountMinor:25n,currency:"USD",actorRef:"operator",destination:policy.destination}));
  const opened=await api.import(s,e);
  await h.client.query(`update ${schema}.refunds set status='succeeded' where id=$1`,[refund.id]);
  const lot=(await snapshot(s)).lots[0]!;
  await insert(h.client,schema,"refund_assessments",{id:id(),project_id:projectId,environment:"test",customer_id:s.customerId,
    refund_id:refund.id,payment_id:s.paymentId,bucket_id:lot.id,target_increment:"25",removed:"0",spent:"25",expired:"0"});
  if(expired) {
    await h.client.query(`update ${schema}.credit_buckets set expires_at=clock_timestamp() where id=$1`,[lot.id]);
    const wasEligible=await h.client.query<{eligible:boolean}>(`select b.expires_at>a.created_at as eligible from ${schema}.credit_buckets b join ${schema}.refund_assessments a on a.bucket_id=b.id where b.id=$1`,[lot.id]);
    expect(wasEligible.rows[0]!.eligible).toBe(true);
  }
  return {f,s,api,e,caseId:opened.case.id,refundId:refund.id,lotId:lot.id};
}
for(const overlap of [false,true]) for(const expired of [false,true]) test(`C02 BC legacy loss review is durable with overlap=${overlap} expiry=${expired}`,async()=>{
  const {f,s,api,e,caseId,refundId,lotId}=await legacyHeldPurchase(expired);
  const other=await fixture("credits"),otherScope=scope(other);
  if(overlap) await api.import(s,evidence(f,{amountMinor:5n}));
  const loss={...e,revision:"2",state:"lost" as const,resolution:"provider-loss"};
  const result=await api.import(s,loss);
  await createCaseService(db,async()=>true).import(s,loss);
  await api.import(s,{...loss,revision:"3",evidenceRef:"synthetic-overlap-read"});
  expect(result.case).toMatchObject({id:caseId,state:"review",resolution:null,assigned_to:e.assignedTo,deadline:e.deadline,next_reconcile_at:e.nextCheck});
  const current=await snapshot(s);
  expect(current.payment.status).toBe("succeeded");
  expect(current.history.filter(f=>f.kind==="case_loss_confirmed")).toHaveLength(1);
  expect(current.history.filter(f=>f.kind==="case_loss_assessed")).toHaveLength(0);
  expect(current.lots.find(l=>l.id===lotId)).toMatchObject({remaining_units:"100"});
  expect(current.lots.find(l=>l.id===lotId)!.held_at).not.toBeNull();
  expect(await tx(t=>getBalance(t,s))).toEqual({available:0n,held:expired?0n:100n,expired:expired?100n:0n});
  expect(await tx(t=>getBalance(t,otherScope))).toMatchObject({available:100n,held:0n});
  expect(await releases(s)).toBe(0);
  const a=await h.client.query<{target_increment:string;removed:string;spent:string;expired:string}>(`select target_increment::text,removed::text,spent::text,expired::text from ${schema}.refund_assessments where refund_id=$1`,[refundId]);
  expect(a.rows).toEqual([{target_increment:"25",removed:"0",spent:"25",expired:"0"}]);
  expect((await h.client.query(`select id from ${schema}.credit_ledger_entries where customer_id=$1`,[s.customerId])).rows).toHaveLength(1);
  expect((await h.client.query(`select id from ${schema}.purchase_receipts where payment_id=$1`,[s.paymentId])).rows).toHaveLength(1);
  const facts=(await api.timeline(s,caseId)).filter(f=>f.kind==="case_transition");
  expect(facts).toHaveLength(3);
  expect(facts.at(-1)!.facts).toMatchObject({state:"lost",resultState:"review"});
  expect((await h.client.query<{n:string}>(`select count(*)::text as n from ${schema}.audit_logs where resource_ref=$1 and action='case.import'`,[caseId])).rows[0]!.n).toBe("3");
  expect((await h.client.query<{n:string}>(`select count(*)::text as n from ${schema}.hook_deliveries where envelope->>'caseId'=$1 and envelope->>'state'='review'`,[caseId])).rows[0]!.n).toBe("2");
});
test("C02 BC an unexpected later write failure rolls back the loss fact and remains visible to the caller",async()=>{
  const {s,api,e,caseId}=await legacyHeldPurchase();
  await h.client.query(`create function ${schema}.interrupt_legacy_loss() returns trigger language plpgsql as $$begin raise exception 'synthetic interruption'; end;$$`);
  await h.client.query(`create trigger interrupt_legacy_loss before insert on ${schema}.payment_events for each row when (NEW.kind='case_transition') execute function ${schema}.interrupt_legacy_loss()`);
  const loss={...e,revision:"2",state:"lost" as const,resolution:"provider-loss"};
  try {await expect(api.import(s,loss)).rejects.toThrow();} finally {
    await h.client.query(`drop trigger interrupt_legacy_loss on ${schema}.payment_events`);await h.client.query(`drop function ${schema}.interrupt_legacy_loss()`);
  }
  expect((await snapshot(s)).history.filter(e=>e.kind==="case_loss_confirmed")).toHaveLength(0);
  expect((await api.get(s,caseId)).state).toBe("open");
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:0n,held:100n});
  const retried=await api.import(s,loss);
  expect(retried.case.state).toBe("review");
  expect((await snapshot(s)).history.filter(e=>e.kind==="case_loss_confirmed")).toHaveLength(1);
  expect((await snapshot(s)).history.filter(e=>e.kind==="case_loss_assessed")).toHaveLength(0);
});
test("C02 BC a legitimate exhausted-source shortfall permits a safe ordinary loss without another debit",async()=>{
  const f=await fixture("credits"),s=scope(f),api=service();
  await tx(t=>spend(t,{...s,groupId:id(),reason:"usage"},80n));
  await api.import(s,evidence(f,{kind:"external_refund",amountMinor:60n,state:"lost",resolution:"confirmed"}));
  const loss=evidence(f,{amountMinor:40n,state:"lost",resolution:"provider-loss"});
  expect((await api.import(s,loss)).case.state).toBe("lost");
  await api.import(s,loss);
  const assessment=(await snapshot(s)).history.find(e=>e.kind==="case_loss_assessed")!;
  expect(assessment.facts).toMatchObject({increment:"40",removed:"0",spent:"40",expired:"0"});
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:0n,held:0n});
  expect((await h.client.query(`select id from ${schema}.credit_ledger_entries where customer_id=$1`,[s.customerId])).rows).toHaveLength(3);
});
test("C02 A a sole mismatch with an unsafe baseline retains assigned review rather than attempting release",async()=>{
  const f=await fixture("credits"),s=scope(f),api=service();
  const r=await tx(t=>reserveRefund(t,{...s,businessKey:id(),amountMinor:25n,currency:"USD",actorRef:"operator",destination:policy.destination}));
  await tx(t=>setPurchaseHold(t,{...s,groupId:id(),reason:"payment-case"},s.paymentId,true));
  await h.client.query(`update ${schema}.refunds set status='succeeded' where id=$1`,[r.id]);
  const lot=(await snapshot(s)).lots[0]!;
  await insert(h.client,schema,"refund_assessments",{id:id(),project_id:projectId,environment:"test",customer_id:s.customerId,
    refund_id:r.id,payment_id:s.paymentId,bucket_id:lot.id,target_increment:"25",removed:"0",spent:"25",expired:"0"});
  const mismatch=await tx(t=>settleObservation(t,f.target,{...f.observation,amountMinor:99n,factKey:id()},policy));
  const result=await api.resolve(s,mismatch.caseId!,mismatchResolution());
  expect(result).toMatchObject({state:"review",resolution:null,assigned_to:policy.assignee});
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:0n,held:100n});
  expect(await releases(s)).toBe(0);
  expect((await api.timeline(s,result.id)).at(-1)!.facts).toMatchObject({resultState:"review",resultResolution:null});
});

test("C02 BC a first verified loss arriving after baseline review is retained exactly once",async()=>{
  const {f,s,api}=await legacyHeldPurchase();
  const e=evidence(f,{kind:"chargeback",amountMinor:5n});
  const opened=await api.import(s,e);
  expect(opened.case.state).toBe("review");
  const loss={...e,revision:"2",state:"lost" as const,resolution:"provider-loss"};
  const verified=await api.import(s,loss);await api.import(s,loss);
  await api.import(s,{...loss,revision:"3",evidenceRef:"synthetic-later-read"});
  expect(verified.case.state).toBe("review");
  const history=(await snapshot(s)).history;
  const positive=history.filter(f=>f.case_id===opened.case.id && f.kind==="case_loss_confirmed");
  expect(positive).toHaveLength(1);
  expect(positive[0]!.facts).toMatchObject({amountMinor:"5"});
  expect(history.filter(f=>f.kind==="case_loss_assessed")).toHaveLength(0);
  expect(await tx(t=>getBalance(t,s))).toMatchObject({available:0n,held:100n});
});
