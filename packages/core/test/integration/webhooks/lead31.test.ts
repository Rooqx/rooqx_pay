import { resolveCustomer } from "../../../src/domain/customers";
import { committed } from "../../../src/orchestration/webhooks/inbox";
import { approveRevision, createOrder, openCheckout } from "../../../src/domain/checkout/orders";
import { claimCheckout } from "../../../src/domain/checkout/attempts";
import { Pool } from "pg";
import { afterEach, beforeEach, expect, test } from "vitest";
import { createDatabaseClientFromConfig, type DatabaseClient } from "../../../src/infra/database/client";
import { parseConfig } from "../../../src/foundation/config";
import type { DatabaseSchema } from "../../../src/infra/database/schema";
import { generateUuidV7 as id } from "../../../src/infra/database/uuid";
import { startPostgres, type PostgresHarness } from "../postgres";
import { install, provision, roles, insert } from "../initial-schema-fixtures";
import { closeSuiteResources, trackPoolRemovals, type PoolRemovals } from "../pool-cleanup";
import { slice2Runtime } from "../../../src/interfaces/http/webhooks/runtime";
import type { ProviderAdapter } from "../../../src/infra/providers/contract";
import type { MerchantBinding } from "../../../src/infra/vault/eligibility";
import { sql } from "kysely";
import { runRepair, type RepairProcessors } from "../../../src/orchestration/reconciliation/runner";
import { recoveryHealth } from "../../../src/orchestration/reconciliation/service";
import type { BacklogStore, BacklogSample } from "../../../src/orchestration/reconciliation/health";
import { acquireLease } from "../../../src/orchestration/reconciliation/leases";
import { rememberRoute } from "../../../src/domain/payments/route";
import { reserveRefund, claimRefund } from "../../../src/domain/refunds";
import { createRefundCoordinator } from "../../../src/orchestration/reconciliation/refund";
import type { CaseHistoryReader } from "../../../src/orchestration/reconciliation/coverage";
import type { CaseEvidence } from "../../../src/domain/payments/cases";
import { observeResource } from "../../../src/orchestration/reconciliation/observation";
import { resourceKey } from "../../../src/orchestration/reconciliation/leases";

const schema = "repair_contention_test";
let h: PostgresHarness;
let pool: Pool;
let db: DatabaseClient<DatabaseSchema>;
let removals: PoolRemovals;
let projectId: string;
beforeEach(async () => {
  h = await startPostgres();
  await provision(h);
  await install(h, schema);
  projectId = (await h.client.query<{ id: string }>(`select id from ${schema}.projects`)).rows[0]!.id;
  pool = new Pool({ connectionString: h.databaseUrl, max: 16, options: `-c role=${roles.runtime}` });
  removals = trackPoolRemovals(pool);
  db = createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({ environment: "test", deployment: "local", database: pool, schema }));
});
afterEach(() => closeSuiteResources({ label: "webhook", database: db, pool, removals, harness: h }));


async function seed(environment: "test"|"live", existing?: MerchantBinding,credits=false) {
  const binding: MerchantBinding = existing ?? {projectId,environment,provider:"paystack",accountId:id(),merchantRef:id()};
  if (!existing) {
    await insert(h.client,schema,"merchant_provider_accounts",{id:binding.accountId,project_id:projectId,environment,provider:"paystack",merchant_ref:binding.merchantRef,verified_at:new Date()});
    await insert(h.client,schema,"credential_versions",{id:id(),project_id:projectId,environment,account_id:binding.accountId,purpose:"api",version:1,source:"environment",activated_at:new Date()});
  }
  const identity={externalId:id()};
  const customer=await committed(db,tx=>resolveCustomer(tx,binding,identity,{scope:binding,identity}));
  const orderId=await committed(db,tx=>createOrder(tx,customer,id()));
  const order={...customer,orderId};
  const revisionId=await committed(db,tx=>approveRevision(tx,order,credits?{mode:"credits",amountMinor:100n,currency:"USD",terms:{units:"100",reverseUnits:true}}:{mode:"payment",amountMinor:100n,currency:"USD",terms:{features:["download"]}}));
  const sessionId=await committed(db,tx=>openCheckout(tx,order,revisionId,new Date(Date.now()+120_000)));
  const d=await committed(db,tx=>claimCheckout(tx,{...order,sessionId,binding,credentialVersion:1}));
  if(d.kind!=="dispatch") throw new Error("Expected dispatch");
  return {binding,d};
}

const scope=()=>({projectId,environment:"test" as const});
const noop={work:async()=>({processed:0,healed:0,skipped:0,error:null}),backlog:async()=>({remaining:0,oldestAt:null})};
type RuntimeOptions=Parameters<typeof slice2Runtime>[2];
function setup(resolvePayment:RuntimeOptions["resolvePayment"],extra:Partial<RuntimeOptions>={}) {
  return slice2Runtime(db,scope(),{policy:{destination:"synthetic",assignee:"operator"},resolvePayment,
    destinations:new Map([["synthetic",async()=>{}]]),paused:()=>false,otherMoney:noop,subscriptions:noop,cleanup:noop,
    readNonPayment:async()=>({kind:"review"}),...extra});
}
test.each([true,false])("F1 unverified oldest account=%s does not starve verified settlement across restart",async unverified=>{
  const a=await seed("test"),b=await seed("test");
  await h.client.query(`update ${schema}.provider_transactions set next_reconcile_at='2001-01-01' where id=$1`,[a.d.claim.attemptId]);
  await h.client.query(`update ${schema}.provider_transactions set next_reconcile_at='2002-01-01' where id=$1`,[b.d.claim.attemptId]);
  if(unverified)await h.client.query(`update ${schema}.merchant_provider_accounts set verified_at=null where id=$1`,[a.binding.accountId]);
  let firstReads=0,secondReads=0;
  const capture=id();
  const resolve:RuntimeOptions["resolvePayment"]=async terms=>{
    if(terms.binding.accountId===a.binding.accountId){firstReads++;throw new Error("synthetic outage");}
    expect(terms.binding.accountId).toBe(b.binding.accountId);
    const providerScope={provider:"paystack",merchantRef:b.binding.merchantRef,environment:"test",apiVersion:"v1"} as const;
    const verifyPayment:ProviderAdapter["verifyPayment"]=async request=>{
      secondReads++;expect(request.reference).toBe(b.d.reference);
      const at=Date.now();
      return {observations:[{...providerScope,reference:b.d.reference,resource:"payment",source:"api_read",schemaVersion:1,
        observedAt:at,effectiveAt:at,ids:{charge:capture,payment:capture},outcome:"verified_success",reason:"confirmed",nextAction:"none",
        amount:{kind:"canonical_money",currency:"USD",amountMinor:100n}}]};
    };
    return {scope:providerScope,region:"NG",method:"card",verifyPayment};
  };
  for(let i=0;i<3;i++){
    const runtime=setup(resolve);
    try{const report=await runtime.reconcile();if(i===0)expect(report.partialFailures).toBeGreaterThan(0);}
    finally{await runtime.close();}
  }
  expect(secondReads).toBe(1);expect(firstReads).toBe(unverified?0:1);
  expect(await h.client.query(`select id from ${schema}.purchase_receipts where order_id=$1`,[b.d.claim.orderId])).toMatchObject({rowCount:1});
  expect(await h.client.query(`select id from ${schema}.purchase_receipts where order_id=$1`,[a.d.claim.orderId])).toMatchObject({rowCount:0});
  const row=await committed(db,tx=>tx.db.selectFrom("provider_transactions").select(["state","next_reconcile_at","last_error_code"]).where("id","=",a.d.claim.attemptId).executeTakeFirstOrThrow());
  expect(row.state).toBe("sending");expect(row.next_reconcile_at!.getTime()).toBeGreaterThan(Date.now());
  if(unverified)expect(row.last_error_code).toBe("verification_required");
});
test("F2 payment transport timeout persists pending retry and excludes another read",async()=>{
  const {d}=await seed("test");
  let reads=0;
  const runtime=setup(async()=>{reads++;return new Promise<never>(()=>{});});
  try {
    await h.client.query(`update ${schema}.provider_transactions set next_reconcile_at=null where id=$1`,[d.claim.attemptId]);
    const target={...scope(),sessionId:d.claim.sessionId,customerId:d.claim.customerId,orderId:d.claim.orderId,attemptId:d.claim.attemptId};
    expect(await runtime.observe(target,Date.now()+2500,new AbortController().signal)).toBe("retry");
    const row=await committed(db,tx=>tx.db.selectFrom("provider_transactions").select(["state","last_error_code","next_reconcile_at"]).where("id","=",d.claim.attemptId).executeTakeFirstOrThrow());
    expect(row).toMatchObject({state:"sending",last_error_code:"unresolved"});
    expect(row.next_reconcile_at!.getTime()).toBeGreaterThan(Date.now());
    const payment=await committed(db,tx=>tx.db.selectFrom("payments").select(["status","next_reconcile_at","last_error_code"]).where("attempt_id","=",d.claim.attemptId).executeTakeFirstOrThrow());
    expect(payment).toMatchObject({status:"pending",next_reconcile_at:row.next_reconcile_at,last_error_code:"unresolved"});
    expect(await runtime.observe(target,Date.now()+5000,new AbortController().signal)).toBe("busy");
    expect(reads).toBe(1);
  } finally {await runtime.close();}
},30000);


async function account(environment:"test"|"live") {
  const accountId=id();
  await insert(h.client,schema,"merchant_provider_accounts",{id:accountId,project_id:projectId,environment,provider:"paystack",merchant_ref:id(),verified_at:new Date()});
  return accountId;
}
test("F3 unsupported history assigns a scoped operator check without inventing a payment",async()=>{
  const a=await account("test"), other=await account("live");
  const failRead=async()=>{throw new Error("No local money");};
  for(let i=0;i<2;i++){
    const runtime=setup(failRead);
    try {
      const report=await runtime.reconcile();
      if(i===0)expect(report.partialFailures).toBeGreaterThan(0);
      const health=await runtime.recoveryHealth(60000);
      expect(health.coverage).toEqual({accounts:1,incomplete:1,gaps:1});
      expect(health.healthy).toBe(true);
    } finally {await runtime.close();}
  }
  const audit=await committed(db,tx=>tx.db.selectFrom("audit_logs").select(["actor_ref","resource_ref","reason_code"]).where("action","=","coverage.operator_check").execute());
  expect(audit).toEqual([{actor_ref:"operator",resource_ref:a,reason_code:"provider_history_unsupported"}]);
  const lease=await committed(db,tx=>tx.db.selectFrom("job_leases").select(["lease_owner","lease_until","last_success_at","last_error_code"])
    .where("job_key","=","coverage:case-history:"+a).executeTakeFirstOrThrow());
  expect(lease).toMatchObject({lease_owner:null,last_success_at:null,last_error_code:"review"});
  expect(lease.lease_until!.getTime()).toBeGreaterThan(Date.now());
  expect(await h.client.query(`select id from ${schema}.job_leases where job_key=$1`,["coverage:case-history:"+other])).toMatchObject({rowCount:0});
  for(const table of ["payments","adjustment_cases","recovery_cursors"])expect(await h.client.query(`select id from ${schema}.${table}`)).toMatchObject({rowCount:0});
});

test("F4 durable fenced sample survives restart, partial work, cancellation and stale takeover",async()=>{
  await h.client.query(`CREATE TABLE ${schema}.backlog_fixture(project_id uuid,environment text,measured_at timestamptz,oldest_due_at timestamptz,remaining int,PRIMARY KEY(project_id,environment)); GRANT SELECT,INSERT,UPDATE ON ${schema}.backlog_fixture TO ${roles.runtime}`);
  const store:BacklogStore={
    async write(tx,s,sample){
      await sql`INSERT INTO backlog_fixture VALUES (${s.projectId},${s.environment},${sample.measuredAt},${sample.oldestDueAt},${sample.remaining})
        ON CONFLICT(project_id,environment) DO UPDATE SET measured_at=excluded.measured_at,oldest_due_at=excluded.oldest_due_at,remaining=excluded.remaining`.execute(tx.db);
    },
    async read(tx,s){
      return (await sql<BacklogSample>`SELECT measured_at AS "measuredAt",oldest_due_at AS "oldestDueAt",remaining FROM backlog_fixture WHERE project_id=${s.projectId} AND environment=${s.environment}`.execute(tx.db)).rows[0]??null;
    }
  };
  const processors:RepairProcessors={inbox:noop,money:noop,subscriptions:noop,hooks:noop,cleanup:noop};
  const run=(signal?:AbortSignal)=>runRepair(db,scope(),processors,{deadline:Date.now()+12000,requestMs:2000,reserveMs:500,backlogStore:store,...(signal?{signal}:{})});
  const health=()=>recoveryHealth(db,scope(),60000,store);
  expect((await health()).backlog).toBeNull();
  const old=Date.now()-60000;
  processors.money={work:async()=>{throw new Error("synthetic");},backlog:async()=>({remaining:2,oldestAt:old})};
  expect(await run()).toMatchObject({remaining:2,error:"partial_failure"});
  const partial=await health();
  expect(partial.backlog).toMatchObject({remaining:2,oldestDueAt:new Date(old)});
  expect(partial.lastSuccessAt).toBeNull();
  processors.money=noop;
  expect(await run()).toMatchObject({remaining:0,error:null});
  const empty=await health();
  expect(empty.backlog).toMatchObject({remaining:0,oldestDueAt:null});
  expect(empty.lastSuccessAt).not.toBeNull();
  const stop=new AbortController();
  processors.money={...noop,backlog:async()=>{stop.abort();return {remaining:9,oldestAt:old};}};
  expect(await run(stop.signal)).toMatchObject({remaining:null,error:"deadline"});
  expect((await health()).backlog).toEqual(empty.backlog);
  processors.money={...noop,backlog:async()=>{
    await h.client.query(`update ${schema}.job_leases set lease_until=clock_timestamp()-interval '1 second' where job_key='repair:sweep'`);
    expect(await acquireLease(db,scope(),"repair:sweep")).not.toBeNull();
    return {remaining:9,oldestAt:old};
  }};
  expect(await run()).toMatchObject({remaining:null,error:"unavailable"});
  expect((await health()).backlog).toEqual(empty.backlog);
  expect((await health()).lastSuccessAt).toEqual(empty.lastSuccessAt);
  expect((await recoveryHealth(db,{...scope(),environment:"live"},60000,store)).backlog).toBeNull();
},30000);


async function capturedPayment(credits=false,existing?:MerchantBinding){
  const {binding,d}=await seed("test",existing,credits),capture=id();
  const providerScope={provider:"paystack",merchantRef:binding.merchantRef,environment:"test",apiVersion:"v1"} as const;
  const runtime=setup(async()=>({scope:providerScope,region:"NG",method:"card",verifyPayment:async()=>{
    const at=Date.now();
    return {observations:[{...providerScope,reference:d.reference,resource:"payment",source:"api_read",schemaVersion:1,
      observedAt:at,effectiveAt:at,ids:{charge:capture,payment:capture},outcome:"verified_success",reason:"confirmed",nextAction:"none",
      amount:{kind:"canonical_money",currency:"USD",amountMinor:100n}}]};
  }}));
  try{
    expect(await runtime.observe({...scope(),sessionId:d.claim.sessionId,customerId:d.claim.customerId,orderId:d.claim.orderId,attemptId:d.claim.attemptId},Date.now()+10000,new AbortController().signal)).toBe("applied");
  }finally{await runtime.close();}
  const payment=await committed(db,async tx=>{
    const p=await tx.db.selectFrom("payments").selectAll().where("attempt_id","=",d.claim.attemptId).where("capture_id","=",capture).executeTakeFirstOrThrow();
    await rememberRoute(tx,p,binding,{region:"NG",method:"card",apiVersion:"v1"},await tx.readClockTimestamp(),"settlement");
    return p;
  });
  return {binding,providerScope,payment,capture,target:{...scope(),customerId:payment.customer_id,paymentId:payment.id}};
}
async function releaseObservationGaps(){
  // Model passage of time without altering application retry logic.
  await h.client.query(`update ${schema}.job_leases set lease_until=clock_timestamp()-interval '1 second',started_at=clock_timestamp()-interval '5 seconds' where job_key<>'repair:sweep'`);
}
test("F2 refund timeout remains reserved, late outcome is ignored and replay is excluded",async()=>{
  const {target,providerScope}=await capturedPayment();
  const r=await committed(db,tx=>reserveRefund(tx,{...target,businessKey:id(),amountMinor:60n,currency:"USD",actorRef:"operator",destination:"synthetic"}));
  await committed(db,tx=>claimRefund(tx,target,r.id));
  await h.client.query(`update ${schema}.refunds set lease_until=clock_timestamp()-interval '1 second',next_reconcile_at=null where id=$1`,[r.id]);
  await releaseObservationGaps();
  let reads=0,late!:()=>void;
  const coordinator=createRefundCoordinator(db,async()=>({scope:providerScope,region:"NG",method:"card",getRefund:async()=>{
    reads++; await new Promise<void>(resolve=>{late=resolve;});
    throw new Error("synthetic late response");
  }}));
  expect(await coordinator.observe(target,r.id,{deadline:Date.now()+2500,reserveMs:1000})).toBe("retry");
  const snapshot=()=>committed(db,tx=>tx.db.selectFrom("refunds").select(["status","next_reconcile_at","last_error_code","amount_minor"]).where("id","=",r.id).executeTakeFirstOrThrow());
  const pending=await snapshot();
  expect(pending).toMatchObject({status:"sending",amount_minor:"60",last_error_code:"unresolved"});
  expect(pending.next_reconcile_at!.getTime()).toBeGreaterThan(Date.now());
  expect(await coordinator.observe(target,r.id,{deadline:Date.now()+5000,reserveMs:1000})).toBe("busy");
  late();
  expect(await snapshot()).toEqual(pending);
  expect(reads).toBe(1);
  await expect(committed(db,tx=>reserveRefund(tx,{...target,businessKey:id(),amountMinor:60n,currency:"USD",actorRef:"operator",destination:"synthetic"}))).rejects.toThrow();
},30000);

test("F3 bounded synthetic page rolls back cursor and import together, replays and overlaps",async()=>{
  const {binding,capture,target}=await capturedPayment();
  await account("live");
  await releaseObservationGaps();
  await h.client.query(`CREATE TABLE ${schema}.history_fixture(project_id uuid,environment text,account_id uuid,provider_id text,revision text,PRIMARY KEY(project_id,environment,account_id,provider_id,revision)); GRANT SELECT,INSERT ON ${schema}.history_fixture TO ${roles.runtime}`);
  const now=new Date();
  const evidence:CaseEvidence={providerId:"synthetic-dispute",revision:"1",kind:"dispute",state:"open",accountId:binding.accountId,merchantRef:binding.merchantRef,
    provider:binding.provider,captureId:capture,amountMinor:20n,currency:"USD",source:"lookup",evidenceRef:"synthetic-proof",verifiedAt:now,
    assignedTo:"operator",deadline:new Date(now.getTime()+60000),nextCheck:new Date(now.getTime()+30000),actorRef:"operator",destination:"synthetic",resolution:null};
  let fail=true;
  const reads:{cursor:string|null;since:Date}[]=[];
  const reader:CaseHistoryReader={
    async readPage(input){
      expect(input.binding).toEqual(binding);reads.push({cursor:input.cursor,since:input.since});
      return {kind:"page",records:[evidence],nextCursor:input.cursor===null?"page-2":null,coveredThrough:now};
    },
    async importCase(tx,s,e){
      expect(s).toEqual(target);
      await sql`INSERT INTO history_fixture VALUES (${s.projectId},${s.environment},${e.accountId},${e.providerId},${e.revision}) ON CONFLICT DO NOTHING`.execute(tx.db);
      if(fail)throw new Error("synthetic crash before cursor commit");
      return "applied";
    }
  };
  async function sweep(){
    const runtime=setup(async()=>{throw new Error("unexpected payment read");},{caseHistory:reader});
    try{return await runtime.reconcile();}finally{await runtime.close();}
  }
  const cursor=()=>committed(db,tx=>tx.db.selectFrom("recovery_cursors").select(["cursor_value","watermark"]).where("account_id","=",binding.accountId).executeTakeFirst());
  const imported=()=>h.client.query(`select * from ${schema}.history_fixture`);
  expect((await sweep()).partialFailures).toBeGreaterThan(0);
  expect(await cursor()).toBeUndefined();expect(await imported()).toMatchObject({rowCount:0});
  fail=false;await releaseObservationGaps();
  await sweep();expect(await cursor()).toEqual({cursor_value:"page-2",watermark:null});
  expect(await imported()).toMatchObject({rowCount:1});
  await releaseObservationGaps();
  await sweep();expect(await cursor()).toEqual({cursor_value:null,watermark:now});
  expect(await imported()).toMatchObject({rowCount:1});
  await releaseObservationGaps();await sweep();
  expect(reads.map(r=>r.cursor)).toEqual([null,null,"page-2",null]);
  expect(reads[0]!.since).toEqual(reads[3]!.since); // overlap clamps at new account's creation
  expect(await imported()).toMatchObject({rowCount:1});
},30000);

test.each(["cancel","takeover"] as const)("F2 %s prevents stale disposition and late evidence",async scenario=>{
  const accountId=await account("test"),identity={accountId,kind:"payment",originalId:id()};
  const stop=new AbortController();
  let enter!:()=>void,reply!:(value:{kind:"verified";value:string})=>void;
  const entered=new Promise<void>(resolve=>{enter=resolve;});
  let writes=0;
  const result=observeResource(db,scope(),identity,{deadline:Date.now()+8000,reserveMs:1000,signal:stop.signal},
    async()=>{enter();return new Promise<{kind:"verified";value:string}>(resolve=>{reply=resolve;});},async()=>{writes++;});
  const outcome=expect(result).rejects.toMatchObject({code:"OUTCOME_UNKNOWN"});
  await entered;
  if(scenario==="cancel")stop.abort();
  else {
    const key=resourceKey(accountId,"payment",identity.originalId);
    await h.client.query(`update ${schema}.job_leases set lease_until=clock_timestamp()-interval '1 second',started_at=clock_timestamp()-interval '5 seconds' where job_key=$1`,[key]);
    const successor=await acquireLease(db,scope(),key);
    expect(successor).not.toBeNull();
    reply({kind:"verified",value:"synthetic"});
    await outcome;
    const row=await committed(db,tx=>tx.db.selectFrom("job_leases").select(["lease_owner","generation"]).where("id","=",successor!.id).executeTakeFirstOrThrow());
    expect(row).toEqual({lease_owner:successor!.owner,generation:successor!.generation});
  }
  await outcome;
  reply({kind:"verified",value:"synthetic"});
  expect(writes).toBe(0);
},20000);

test("R3 idle coverage preserves five admissions per class across rotated priority",async()=>{
  const order:string[]=[];
  const busy=(kind:string)=>({...noop,work:async()=>{order.push(kind);return {processed:1,healed:0,skipped:0,error:null};}});
  const processors={inbox:busy("inbox"),money:busy("money"),subscriptions:busy("subscriptions"),hooks:busy("hooks"),cleanup:busy("cleanup")};
  let scans=0;
  const run=()=>runRepair(db,scope(),processors,{deadline:Date.now()+30000,requestMs:2000,reserveMs:500,
    coverage:async()=>{scans++;return noop.work();}});
  for(let i=0;i<5;i++){
    const r=await run();
    expect(Object.values(r.byClass).map(c=>c.processed)).toEqual([5,5,5,5,5]);
    expect(r.processed).toBe(25);
    expect(scans).toBe(i+1);
  }
  expect([0,25,50,75,100].map(index=>order[index])).toEqual(["inbox","money","subscriptions","hooks","cleanup"]);
},30000);

test("R3 actual history uses a money slot; spare slots redistribute and insufficient budget starts no work",async()=>{
  const busy={...noop,work:async()=>({processed:1,healed:0,skipped:0,error:null})};
  const processors:RepairProcessors={inbox:busy,money:busy,subscriptions:busy,hooks:busy,cleanup:busy};
  let history=0;
  const coverage=async()=>{history++;return {processed:1,healed:0,skipped:0,error:null};};
  const run=()=>runRepair(db,scope(),processors,{deadline:Date.now()+30000,requestMs:2000,reserveMs:500,coverage});
  const full=await run();
  expect(Object.values(full.byClass).map(c=>c.processed)).toEqual([5,4,5,5,5]);
  expect(full.coverageCounts).toMatchObject({processed:1});
  expect(full.processed).toBe(25);
  processors.inbox=noop;
  const spare=await run();
  expect(spare.byClass.inbox.processed).toBe(0);
  expect(spare.processed).toBe(24); // existing ordinary empty probe consumes one conservative admission
  expect(Object.values(spare.byClass).some(c=>c.processed>5)).toBe(true);
  const stopped=await runRepair(db,scope(),processors,{deadline:Date.now()+800,requestMs:700,reserveMs:500,coverage});
  expect(stopped).toMatchObject({acquired:false,error:"deadline",processed:0});
  expect(history).toBe(2);
},30000);

test("R1 unsupported history progresses with recurring same-account money across restarts",async()=>{
  const {binding}=await seed("test");
  let reads=0,pages=0;
  const reader:CaseHistoryReader={async readPage(){pages++;return {kind:"unsupported"};},async importCase(){throw Error("unexpected import");}};
  for(let i=0;i<4;i++){
    const runtime=setup(async()=>{reads++;throw Error("synthetic transient outage");},{caseHistory:reader});
    try{
      const before=reads+pages;
      await releaseObservationGaps();
      await h.client.query(`update ${schema}.provider_transactions set next_reconcile_at=clock_timestamp() where account_id=$1`,[binding.accountId]);
      await runtime.reconcile();
      expect(reads+pages-before).toBeLessThanOrEqual(1);
    }finally{await runtime.close();}
  }
  expect(reads).toBeGreaterThan(0);
  expect(pages).toBeGreaterThan(0);
  const audit=await committed(db,tx=>tx.db.selectFrom("audit_logs").select(["actor_ref","reason_code"]).where("action","=","coverage.operator_check").where("resource_ref","=",binding.accountId).execute());
  expect(audit).toEqual([{actor_ref:"operator",reason_code:"provider_history_unsupported"}]);
},30000);

function historyEvidence(binding:MerchantBinding,captureId:string,providerId="synthetic-dispute"):CaseEvidence{
  const now=new Date();
  return {providerId,revision:"1",kind:"dispute",state:"open",accountId:binding.accountId,merchantRef:binding.merchantRef,
    provider:binding.provider,captureId,amountMinor:20n,currency:"USD",source:"lookup",evidenceRef:"synthetic-proof",verifiedAt:now,
    assignedTo:"operator",deadline:new Date(now.getTime()+60000),nextCheck:new Date(now.getTime()+30000),actorRef:"operator",destination:"synthetic",resolution:null};
}
async function historyFixture(){
  await h.client.query(`CREATE TABLE ${schema}.history_fixture(project_id uuid,environment text,account_id uuid,provider_id text,revision text,PRIMARY KEY(project_id,environment,account_id,provider_id,revision)); GRANT SELECT,INSERT ON ${schema}.history_fixture TO ${roles.runtime}`);
}
const importedHistory=()=>h.client.query(`select * from ${schema}.history_fixture`);
async function historySweep(reader:CaseHistoryReader){
  const runtime=setup(async()=>{throw Error("unexpected payment read");},{caseHistory:reader});
  try{return await runtime.reconcile();}finally{await runtime.close();}
}
test("R1 ready history on multiple accounts and recurring money share admission without duplicate reads",async()=>{
  const a=await capturedPayment(),b=await capturedPayment();
  await seed("test",a.binding);await seed("test",b.binding);
  await historyFixture();
  const money=new Set<string>(),pages=new Set<string>(),calls=new Map<string,number>();
  function seen(accountId:string){calls.set(accountId,(calls.get(accountId)??0)+1);}
  const reader:CaseHistoryReader={
    async readPage({binding}){
      seen(binding.accountId);pages.add(binding.accountId);
      if(binding.accountId===b.binding.accountId)return {kind:"unsupported"};
      expect(binding).toEqual(a.binding);
      return {kind:"page",records:[historyEvidence(binding,a.capture)],nextCursor:null,coveredThrough:new Date()};
    },
    async importCase(tx,s,e){
      expect(s).toEqual(a.target);
      await sql`INSERT INTO history_fixture VALUES (${s.projectId},${s.environment},${e.accountId},${e.providerId},${e.revision}) ON CONFLICT DO NOTHING`.execute(tx.db);
      return "applied";
    }
  };
  for(let i=0;i<6;i++){
    calls.clear();
    await h.client.query(`update ${schema}.job_leases set lease_until=clock_timestamp()-interval '1 second',started_at=clock_timestamp()-interval '5 seconds' where job_key like 'resource:%'`);
    await h.client.query(`update ${schema}.provider_transactions set next_reconcile_at=clock_timestamp() where state='sending'`);
    await h.client.query(`update ${schema}.payments set next_reconcile_at=clock_timestamp() where status='pending'`);
    const runtime=setup(async({binding})=>{seen(binding.accountId);money.add(binding.accountId);throw Error("synthetic outage");},{caseHistory:reader});
    try{await runtime.reconcile();}finally{await runtime.close();}
    expect([...calls.values()].every(n=>n===1)).toBe(true);
  }
  expect(money).toEqual(new Set([a.binding.accountId,b.binding.accountId]));
  expect(pages).toEqual(money);
  expect(await importedHistory()).toMatchObject({rowCount:1});
  expect(await recoveryHealth(db,scope(),60000)).toMatchObject({coverage:{accounts:2,incomplete:1,gaps:1}});
},30000);

test("R2 unmatched page requires durable assigned coverage gap",async()=>{
  const {binding}=await seed("test");
  await h.client.query(`update ${schema}.provider_transactions set next_reconcile_at=now()+interval '1 hour'`);
  await h.client.query(`update ${schema}.payments set next_reconcile_at=now()+interval '1 hour'`);
  let pages=0,imports=0;
  const reader:CaseHistoryReader={async readPage(){pages++;return {kind:"page",records:[historyEvidence(binding,"unmatched")],nextCursor:null,coveredThrough:new Date()};},
    async importCase(){imports++;return "applied";}};
  for(let i=0;i<3;i++){await releaseObservationGaps();expect((await historySweep(reader)).partialFailures).toBeGreaterThan(0);}
  const {coverage}=await recoveryHealth(db,scope(),60000);
  const audit=await h.client.query(`select actor_ref,reason_code from ${schema}.audit_logs where action='coverage.operator_check' and resource_ref=$1`,[binding.accountId]);
  expect(imports).toBe(0);
  expect(pages).toBeGreaterThan(0);
  expect(coverage.gaps).toBe(1);
  expect(audit.rows).toContainEqual({actor_ref:"operator",reason_code:"provider_history_evidence_blocked"});
  expect(audit.rowCount).toBe(1);
},30000);

test("R2 mixed page rolls back import and cursor, deduplicates assignment and advances after repair",async()=>{
  const {binding,capture,target}=await capturedPayment();
  const other=await account("test");
  await historyFixture();
  await releaseObservationGaps();
  const watermark=new Date(),prior={watermark,cursor_value:"prior-page"};
  await insert(h.client,schema,"recovery_cursors",{id:id(),project_id:projectId,environment:"test",account_id:binding.accountId,stream:"case-history",...prior});
  const evidence=historyEvidence(binding,capture);
  let repaired=false,imports=0,through=watermark;
  const reader:CaseHistoryReader={
    async readPage(input){
      if(input.binding.accountId===other)return {kind:"unsupported"};
      expect(input.cursor).toBe(prior.cursor_value);
      through=new Date();
      return {kind:"page",records:[evidence,{...evidence,providerId:"second-synthetic-dispute",captureId:repaired?capture:"unmatched"}],nextCursor:null,coveredThrough:through};
    },
    async importCase(tx,s,e){
      expect(s).toEqual(target);imports++;
      await sql`INSERT INTO history_fixture VALUES (${s.projectId},${s.environment},${e.accountId},${e.providerId},${e.revision}) ON CONFLICT DO NOTHING`.execute(tx.db);
      return "applied";
    }
  };
  const cursor=()=>committed(db,tx=>tx.db.selectFrom("recovery_cursors").select(["cursor_value","watermark"]).where("account_id","=",binding.accountId).executeTakeFirstOrThrow());
  const audit=()=>committed(db,tx=>tx.db.selectFrom("audit_logs").select(["actor_ref","reason_code"]).where("action","=","coverage.operator_check").where("resource_ref","=",binding.accountId).execute());
  const financial=()=>committed(db,tx=>tx.db.selectFrom("payments").selectAll().where("id","=",target.paymentId).executeTakeFirstOrThrow());
  const before=await financial();
  expect((await historySweep(reader)).partialFailures).toBeGreaterThan(0);
  expect(imports).toBe(1);expect(await importedHistory()).toMatchObject({rowCount:0});expect(await cursor()).toEqual(prior);
  const gap=await committed(db,tx=>tx.db.selectFrom("job_leases").select(["last_error_code","lease_until","last_success_at","lease_owner"]).where("job_key","=","coverage:case-history:"+binding.accountId).executeTakeFirstOrThrow());
  expect(gap).toMatchObject({last_error_code:"history_evidence_blocked",last_success_at:null,lease_owner:null});
  expect(gap.lease_until!.getTime()).toBeGreaterThan(Date.now());
  await historySweep(reader);
  expect(await recoveryHealth(db,scope(),60000)).toMatchObject({coverage:{accounts:2,gaps:2}});
  const retryTarget=()=>h.client.query(`update ${schema}.job_leases set lease_until=clock_timestamp()-interval '1 second',started_at=clock_timestamp()-interval '5 seconds' where job_key=$1 or job_key like 'resource:%'`,["coverage:case-history:"+binding.accountId]);
  await retryTarget();
  await historySweep(reader);
  expect(imports).toBe(2);expect(await importedHistory()).toMatchObject({rowCount:0});expect(await cursor()).toEqual(prior);
  expect(await audit()).toEqual([{actor_ref:"operator",reason_code:"provider_history_evidence_blocked"}]);
  expect(await financial()).toEqual(before);
  repaired=true;await retryTarget();
  await historySweep(reader);
  expect(await importedHistory()).toMatchObject({rowCount:2});
  expect(await cursor()).toEqual({cursor_value:null,watermark:through});
  expect(through.getTime()).toBeGreaterThan(watermark.getTime());
  await historySweep(reader);
  expect(imports).toBe(4);expect(await importedHistory()).toMatchObject({rowCount:2});
  expect(await financial()).toEqual(before);
  expect(await audit()).toHaveLength(1);
  expect(await recoveryHealth(db,scope(),60000)).toMatchObject({coverage:{accounts:2,gaps:1}});
},30000);

test("R2 transient contention and provider outage do not create evidence assignments",async()=>{
  const {binding,capture}=await capturedPayment();
  await releaseObservationGaps();
  let mode:"deferred"|"database"|"outage"|"applied"|"blocked"="deferred";
  const reader:CaseHistoryReader={
    async readPage(){
      if(mode==="outage")throw Error("synthetic provider outage");
      return {kind:"page",records:[historyEvidence(binding,capture)],nextCursor:null,coveredThrough:new Date()};
    },
    async importCase(tx){
      if(mode==="database")await sql`SELECT id FROM deliberately_missing_history_fixture`.execute(tx.db);
      return mode==="applied"?"applied":mode==="blocked"?"blocked":"deferred";
    }
  };
  for(const next of ["deferred","database","outage"] as const){
    mode=next;await releaseObservationGaps();
    expect((await historySweep(reader)).partialFailures).toBeGreaterThan(0);
    expect(await recoveryHealth(db,scope(),60000)).toMatchObject({coverage:{accounts:1,incomplete:1,gaps:0}});
    expect(await h.client.query(`select id from ${schema}.audit_logs where action='coverage.operator_check'`)).toMatchObject({rowCount:0});
    expect(await h.client.query(`select id from ${schema}.recovery_cursors`)).toMatchObject({rowCount:0});
  }
  mode="blocked";await releaseObservationGaps();
  expect((await historySweep(reader)).partialFailures).toBeGreaterThan(0);
  expect(await recoveryHealth(db,scope(),60000)).toMatchObject({coverage:{accounts:1,incomplete:1,gaps:1}});
  mode="outage";await releaseObservationGaps();
  expect((await historySweep(reader)).partialFailures).toBeGreaterThan(0);
  expect(await recoveryHealth(db,scope(),60000)).toMatchObject({coverage:{accounts:1,incomplete:1,gaps:1}});
  expect(await h.client.query(`select id from ${schema}.audit_logs where action='coverage.operator_check'`)).toMatchObject({rowCount:1});
  mode="applied";await releaseObservationGaps();
  await historySweep(reader);
  expect(await recoveryHealth(db,scope(),60000)).toMatchObject({coverage:{accounts:1,incomplete:0,gaps:0}});
},30000);

test("R2 successor taking coverage ownership at page rollback blocks stale gap and release",async()=>{
  const {binding,capture}=await capturedPayment();
  await releaseObservationGaps();
  const successor=id(),jobKey="coverage:case-history:"+binding.accountId;
  const conn=await pool.connect();
  let takeover:Promise<unknown>|undefined;
  const pid=(await conn.query<{pid:number}>("select pg_backend_pid() AS pid")).rows[0]!.pid;
  const reader:CaseHistoryReader={
    async readPage(){
      const first=historyEvidence(binding,capture);
      return {kind:"page",records:[first,{...first,captureId:"unmatched",providerId:"second-synthetic-dispute"}],nextCursor:null,coveredThrough:new Date()};
    },
    async importCase(){
      // Explicit PostgreSQL barrier: after the page rollback, this queued independent
      // session simulates an expired generation's replacement before the gap write.
      takeover=conn.query(`UPDATE ${schema}.job_leases SET generation=generation+1,lease_owner=$1,lease_until=clock_timestamp()+interval '90 seconds' WHERE job_key=$2 RETURNING generation`,[successor,jobKey]);
      const end=Date.now()+3000;
      for(;;){
        const blocked=(await h.client.query<{blocked:boolean}>("select cardinality(pg_blocking_pids($1))>0 AS blocked",[pid])).rows[0]!.blocked;
        if(blocked)break;
        if(Date.now()>=end)throw Error("Expected page fence barrier");
        await new Promise<void>(resolve=>setTimeout(resolve,5));
      }
      return "applied";
    }
  };
  try{
    expect((await historySweep(reader)).partialFailures).toBeGreaterThan(0);
    expect(takeover).toBeDefined();
    await takeover;
    const row=await committed(db,tx=>tx.db.selectFrom("job_leases").select(["lease_owner","generation","last_error_code","last_success_at"]).where("job_key","=",jobKey).executeTakeFirstOrThrow());
    expect(row).toEqual({lease_owner:successor,generation:"2",last_error_code:null,last_success_at:null});
    expect(await h.client.query(`select id from ${schema}.audit_logs where action='coverage.operator_check'`)).toMatchObject({rowCount:0});
    expect(await h.client.query(`select id from ${schema}.recovery_cursors`)).toMatchObject({rowCount:0});
  }finally{await takeover;conn.release();}
},30000);

test("Owner F4 installed sweep persists measured zero",async()=>{
 const runtime=setup(async()=>{throw Error("unexpected transport")});
 try{expect((await runtime.reconcile()).remaining).toBe(0);}finally{await runtime.close();}
 const restarted=setup(async()=>{throw Error("unexpected transport")});
 try{expect((await restarted.recoveryHealth(60000)).backlog).toMatchObject({remaining:0,oldestDueAt:null,measuredAt:expect.any(Date)});}finally{await restarted.close();}
});
test("Owner F3 provider only page imports real domain case",async()=>{
 const {binding,capture}=await capturedPayment();
 await releaseObservationGaps();
 const evidence=historyEvidence(binding,capture);
 const reader={async readPage(){return {kind:"page" as const,records:[evidence],nextCursor:null,coveredThrough:new Date()};}};
 const runtime=setup(async()=>{throw Error("unexpected transport")},{qualifiedCaseHistory:reader});
 try{await runtime.reconcile();}finally{await runtime.close();}
 expect((await h.client.query(`select * from ${schema}.adjustment_cases`)).rows).toHaveLength(1);
});

async function ownerSweep(reader:NonNullable<RuntimeOptions["qualifiedCaseHistory"]>){
  await releaseObservationGaps();
  const runtime=setup(async()=>{throw Error("unexpected payment lookup")},{qualifiedCaseHistory:reader});
  try{return await runtime.reconcile();}finally{await runtime.close();}
}
async function ownerFinancial(paymentId:string){
  const client=h.client;
  const q=async<T extends Record<string,unknown>>(sqlText:string)=>(await client.query<T>(sqlText,[paymentId])).rows;
  return {
    cases:await q<{id:string;state:string;resolution:string|null;amount_minor:string;assigned_to:string;deadline:Date}>(`select id,state,resolution,amount_minor,assigned_to,deadline from ${schema}.adjustment_cases where payment_id=$1 order by id`),
    lot:await q<{remaining_units:string;held_at:Date|null}>(`select remaining_units,held_at from ${schema}.credit_buckets where payment_id=$1`),
    payment:await q<{status:string;dispute_status:string;refund_status:string;amount_minor:string}>(`select status,dispute_status,refund_status,amount_minor from ${schema}.payments where id=$1`),
    receipts:await q<{id:string}>(`select id from ${schema}.purchase_receipts where payment_id=$1`),
    transitions:await q<{fact_key:string;kind:string}>(`select fact_key,kind from ${schema}.payment_events where payment_id=$1 and kind in ('case_transition','credit_hold','credit_release','case_loss_assessed','case_loss_confirmed') order by id`),
    hooks:await q<{event_key:string}>(`select event_key from ${schema}.hook_deliveries where envelope->>'paymentId'=$1::text and envelope->>'kind'='onPaymentCaseChanged' order by id`)
  };
}
test("Owner F3 real page credit hold, exact replay, conflict, mixed rollback, and cross-customer denial",async()=>{
  const a=await capturedPayment(true);await releaseObservationGaps();
  const b=await capturedPayment(true,a.binding);
  const e=historyEvidence(a.binding,a.capture);
  const initial=await ownerFinancial(a.payment.id), other=await ownerFinancial(b.payment.id);
  let records=[e];
  let unsupported=false;
  const reader:NonNullable<RuntimeOptions["qualifiedCaseHistory"]>={async readPage(input){
    expect(input.credentialVersion).toBe(1);
    return unsupported?{kind:"unsupported"}:{kind:"page",records,nextCursor:null,coveredThrough:new Date()};
  }};
  const cursor=async()=>(await h.client.query(`select cursor_value,watermark from ${schema}.recovery_cursors where account_id=$1`,[a.binding.accountId])).rows;
  await ownerSweep(reader);
  const applied=await ownerFinancial(a.payment.id);
  expect(applied.cases).toHaveLength(1);
  expect(applied.cases[0]).toMatchObject({state:"open",amount_minor:"20",assigned_to:"operator",deadline:e.deadline});
  expect(applied.lot).toEqual([{remaining_units:"100",held_at:expect.any(Date)}]);
  expect(applied.payment[0]).toMatchObject({status:"succeeded",dispute_status:"open",amount_minor:"100"});
  expect(applied.receipts).toEqual(initial.receipts);
  expect(applied.transitions.map(t=>t.kind).sort()).toEqual(["case_transition","credit_hold"]);
  expect(applied.hooks).toHaveLength(1);
  expect(await ownerFinancial(b.payment.id)).toEqual(other);
  await ownerSweep(reader);
  expect(await ownerFinancial(a.payment.id)).toEqual(applied);
  const saved=await cursor();
  expect(saved).toHaveLength(1);
  for(const bad of [
    [{...e,amountMinor:21n}],
    [{...e,providerId:"new-before-missing"},{...e,providerId:"unknown",captureId:"unknown"}],
    [{...e,captureId:b.capture}],
    [{...e,accountId:id()}]
  ]){
    records=bad;
    await ownerSweep(reader);
    expect(await cursor()).toEqual(saved);
    expect(await ownerFinancial(a.payment.id)).toEqual(applied);
    expect(await ownerFinancial(b.payment.id)).toEqual(other);
    expect((await recoveryHealth(db,scope(),60000)).coverage.gaps).toBe(1);
  }
  unsupported=true;
  await ownerSweep(reader);
  expect(await cursor()).toEqual(saved);
  expect(await ownerFinancial(a.payment.id)).toEqual(applied);
},30000);

test("Owner F3 cursor failure rolls back real case, credit hold, evidence and outbox",async()=>{
  const {binding,capture,payment}=await capturedPayment(true);
  const evidence=historyEvidence(binding,capture);
  const reader={async readPage(){return {kind:"page" as const,records:[evidence],nextCursor:null,coveredThrough:new Date()};}};
  const before=await ownerFinancial(payment.id);
  await h.client.query(`CREATE FUNCTION ${schema}.reject_cursor() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic cursor failure'; END $$;
    CREATE TRIGGER reject_cursor BEFORE INSERT OR UPDATE ON ${schema}.recovery_cursors FOR EACH ROW EXECUTE FUNCTION ${schema}.reject_cursor()`);
  expect((await ownerSweep(reader)).partialFailures).toBeGreaterThan(0);
  expect(await ownerFinancial(payment.id)).toEqual(before);
  expect((await h.client.query(`select * from ${schema}.recovery_cursors`)).rows).toHaveLength(0);
  expect((await recoveryHealth(db,scope(),60000)).coverage.gaps).toBe(0);
  await h.client.query(`DROP TRIGGER reject_cursor ON ${schema}.recovery_cursors`);
  await ownerSweep(reader);
  expect((await ownerFinancial(payment.id)).cases).toHaveLength(1);
},30000);

test("Owner F3 overdue scoped revisit obeys active and expired authority, then applies verified loss without regrant",async()=>{
  const {binding,capture,payment}=await capturedPayment(true);
  const e={...historyEvidence(binding,capture),deadline:new Date(Date.now()-1000)};
  await ownerSweep({async readPage(){return {kind:"page",records:[e],nextCursor:null,coveredThrough:new Date()};}});
  const before=await ownerFinancial(payment.id);
  const caseId=before.cases[0]!.id;
  const due=()=>h.client.query(`update ${schema}.adjustment_cases set next_reconcile_at=clock_timestamp()-interval '1 second' where id=$1`,[caseId]);
  const expire=()=>h.client.query(`update ${schema}.adjustment_cases set lease_until=clock_timestamp()-interval '1 second' where id=$1`,[caseId]);
  const successor=id();
  await h.client.query(`update ${schema}.adjustment_cases set lease_owner=$1,lease_until=clock_timestamp()+interval '60 seconds' where id=$2`,[successor,caseId]);
  let mode="active",reads=0;
  const loss={...e,revision:"2",state:"lost" as const,resolution:"verified-loss"};
  const reader:NonNullable<RuntimeOptions["qualifiedCaseHistory"]>={async readPage(){return {kind:"page",records:[loss],nextCursor:null,coveredThrough:new Date()};},
    async readCase(input){
      reads++;expect(input.providerId).toBe(e.providerId);expect(input.captureId).toBe(capture);expect(input.credentialVersion).toBe(1);
      expect(input.binding).toEqual(binding);
      if(mode==="unsupported") return {kind:"unsupported"};
      if(mode==="expired") await expire();
      if(mode==="takeover") {
        await expire();
        await h.client.query(`update ${schema}.adjustment_cases set lease_owner=$1,generation=generation+1,lease_until=clock_timestamp()+interval '60 seconds' where id=$2`,[successor,caseId]);
      }
      return {kind:"evidence",evidence:loss};
    }};
  const authority=async()=>(await h.client.query(`select lease_owner,generation from ${schema}.adjustment_cases where id=$1`,[caseId])).rows[0];
  const active=await authority();
  await due();await ownerSweep(reader);
  expect(reads).toBe(0);expect(await authority()).toEqual(active);
  const revisit=async()=>{
    await releaseObservationGaps();
    // Isolate the case-specific admission from the shared account's listing cooldown.
    await h.client.query(`update ${schema}.job_leases set lease_until=clock_timestamp()+interval '1 hour' where job_key=$1`,["coverage:case-history:"+binding.accountId]);
    const runtime=setup(async()=>{throw Error("unexpected lookup")},{qualifiedCaseHistory:reader});
    try{await runtime.reconcile();}finally{await runtime.close();}
  };
  for(mode of ["unsupported","expired","takeover"]){
    await expire();await due();await revisit();
    expect(await ownerFinancial(payment.id)).toEqual(before);
    if(mode==="takeover")expect((await authority()).lease_owner).toBe(successor);
  }
  expect(reads).toBe(3);
  mode="valid";
  await expire();await due();await revisit();
  const after=await ownerFinancial(payment.id);
  expect(reads).toBe(4);
  expect(after.cases[0]).toMatchObject({state:"lost",resolution:"verified-loss",deadline:e.deadline,assigned_to:"operator"});
  expect(after.lot[0]).toMatchObject({remaining_units:"80",held_at:null});
  expect(after.receipts).toEqual(before.receipts);
  expect(after.transitions.map(t=>t.kind)).toContain("case_loss_assessed");
  expect((await h.client.query(`select id from ${schema}.audit_logs where resource_ref=$1 and action='case.review.overdue'`,[caseId])).rows).toHaveLength(1);
  await ownerSweep(reader);
  expect(await ownerFinancial(payment.id)).toEqual(after);
  await ownerSweep({async readPage(){return {kind:"page",records:[{...loss,revision:"3",state:"won",resolution:"contrary"}],nextCursor:null,coveredThrough:new Date()};}});
  expect(await ownerFinancial(payment.id)).toEqual(after);
},30000);

test("Owner F4 installed sample survives partial, unavailable, canceled, stale and denied writes across clients",async()=>{
  const processors:RepairProcessors={inbox:noop,money:noop,subscriptions:noop,hooks:noop,cleanup:noop};
  const run=(signal?:AbortSignal)=>runRepair(db,scope(),processors,{deadline:Date.now()+12000,requestMs:2000,reserveMs:500,...(signal?{signal}:{})});
  const health=()=>recoveryHealth(db,scope(),60000);
  expect(await health()).toMatchObject({backlog:null,backlogUnavailable:false,backlogStale:true,lastSuccessAt:null});
  const old=Date.now()-60000;
  processors.money={work:async()=>{throw Error("synthetic")},backlog:async()=>({remaining:3,oldestAt:old})};
  expect(await run()).toMatchObject({remaining:3,error:"partial_failure"});
  const partial=await health();
  expect(partial.backlog).toMatchObject({remaining:3,oldestDueAt:new Date(old)});
  expect(partial.lastSuccessAt).toBeNull();
  const freshPool=new Pool({connectionString:h.databaseUrl,max:2,options:`-c role=${roles.runtime}`});
  const fresh=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",database:freshPool,schema}));
  try{expect((await recoveryHealth(fresh,scope(),60000)).backlog).toEqual(partial.backlog);}
  finally{await fresh.close();await freshPool.end();}
  const cancelled=new AbortController();
  processors.money={...noop,backlog:async()=>{cancelled.abort();return {remaining:9,oldestAt:old};}};
  expect(await run(cancelled.signal)).toMatchObject({remaining:null,error:"deadline"});
  expect((await health()).backlog).toEqual(partial.backlog);
  processors.money={...noop,backlog:async()=>{throw Error("measurement unavailable");}};
  expect(await run()).toMatchObject({remaining:null,error:"partial_failure"});
  expect((await health()).backlog).toEqual(partial.backlog);
  processors.money=noop;
  await h.client.query(`REVOKE UPDATE (backlog_measured_at,backlog_oldest_due_at,backlog_remaining) ON ${schema}.job_leases FROM ${roles.runtime}`);
  expect(await run()).toMatchObject({remaining:null,error:"partial_failure"});
  expect(await health()).toMatchObject({backlog:partial.backlog,lastSuccessAt:null,hasError:true,healthy:false});
  await h.client.query(`GRANT UPDATE (backlog_measured_at,backlog_oldest_due_at,backlog_remaining) ON ${schema}.job_leases TO ${roles.runtime}`);
  processors.money={...noop,backlog:async()=>{
    await h.client.query(`update ${schema}.job_leases set lease_until=clock_timestamp()-interval '1 second' where job_key='repair:sweep'`);
    expect(await acquireLease(db,scope(),"repair:sweep")).not.toBeNull();
    return {remaining:9,oldestAt:old};
  }};
  expect(await run()).toMatchObject({remaining:null,error:"unavailable"});
  expect((await health()).backlog).toEqual(partial.backlog);
  expect((await recoveryHealth(db,{...scope(),environment:"live"},60000)).backlog).toBeNull();
  await h.client.query(`ALTER TABLE ${schema}.job_leases DROP COLUMN backlog_remaining`);
  expect(await health()).toMatchObject({backlog:null,backlogUnavailable:true,backlogStale:true});
},30000);

test("Owner F3 fixed snapshot, scoped credential rotation, and lost job fence cannot advance actual history",async()=>{
  const {binding,capture,payment}=await capturedPayment(true);
  const first=historyEvidence(binding,capture), second={...first,providerId:"second-case"};
  const through=new Date();
  let mode="first";
  const reader:NonNullable<RuntimeOptions["qualifiedCaseHistory"]>={async readPage(input){
    if(mode==="first")return {kind:"page",records:[first],nextCursor:"opaque-next",coveredThrough:through};
    expect(input.cursor).toBe("opaque-next");
    if(mode==="rotate"){
      await h.client.query(`update ${schema}.credential_versions set revoked_at=clock_timestamp() where account_id=$1`,[binding.accountId]);
    }
    if(mode==="takeover"){
      await h.client.query(`update ${schema}.job_leases set lease_until=clock_timestamp()-interval '1 second' where job_key='repair:sweep'`);
      expect(await acquireLease(db,scope(),"repair:sweep")).not.toBeNull();
    }
    return {kind:"page",records:[second],nextCursor:null,coveredThrough:mode==="mismatch"?new Date(through.getTime()+1):through};
  }};
  await ownerSweep(reader);
  const state=await ownerFinancial(payment.id),cursor=async()=>(await h.client.query(`select cursor_value,watermark from ${schema}.recovery_cursors`)).rows;
  const saved=await cursor();
  expect(state.cases).toHaveLength(1);
  expect(saved[0]).toMatchObject({watermark:null,cursor_value:expect.stringContaining("opaque-next")});
  for(mode of ["mismatch","rotate","takeover"]){
    await ownerSweep(reader);
    expect(await cursor()).toEqual(saved);
    expect(await ownerFinancial(payment.id)).toEqual(state);
    if(mode==="rotate")await h.client.query(`update ${schema}.credential_versions set revoked_at=null where account_id=$1`,[binding.accountId]);
    if(mode==="takeover")await h.client.query(`update ${schema}.job_leases set lease_until=clock_timestamp()-interval '1 second' where job_key='repair:sweep'`);
  }
  mode="ok";
  await ownerSweep(reader);
  expect((await ownerFinancial(payment.id)).cases).toHaveLength(2);
  expect(await cursor()).toEqual([{cursor_value:null,watermark:through}]);
},30000);

test("Owner F4 persisted oldest due is retry eligibility, not original hook creation",async()=>{
  const created=new Date(Date.now()-120000),due=new Date(Date.now()-15000);
  await insert(h.client,schema,"hook_deliveries",{id:id(),project_id:projectId,environment:"test",event_key:"synthetic-due",
    destination:"synthetic",delivery_key:id(),state:"pending",envelope:"{}",created_at:created,next_reconcile_at:due});
  const runtime=setup(async()=>{throw Error("unexpected transport")},{paused:()=>true});
  try{
    expect((await runtime.reconcile()).remaining).toBe(1);
    expect((await runtime.recoveryHealth(60000)).backlog).toMatchObject({remaining:1,oldestDueAt:due});
  }finally{await runtime.close();}
});

type QualifiedHistory=NonNullable<RuntimeOptions["qualifiedCaseHistory"]>;
const historyPage=(records:readonly CaseEvidence[])=>({kind:"page" as const,records,nextCursor:null,coveredThrough:new Date()});
const coverageRow=(accountId:string)=>committed(db,tx=>tx.db.selectFrom("job_leases")
  .select(["last_error_code","last_success_at","lease_until","lease_owner"]).where("project_id","=",projectId)
  .where("environment","=","test").where("job_key","=","coverage:case-history:"+accountId).executeTakeFirstOrThrow());
const historyCursor=(accountId:string)=>committed(db,tx=>tx.db.selectFrom("recovery_cursors")
  .select(["cursor_value","watermark"]).where("project_id","=",projectId).where("environment","=","test")
  .where("account_id","=",accountId).where("stream","=","case-history").executeTakeFirst());
const coverageAssignments=(accountId:string)=>committed(db,tx=>tx.db.selectFrom("audit_logs").select(["actor_ref","reason_code"])
  .where("project_id","=",projectId).where("environment","=","test").where("resource_ref","=",accountId)
  .where("action","=","coverage.operator_check").execute());
const historyHealth=async()=> (await recoveryHealth(db,scope(),60000)).coverage;
const caseImportAudits=()=>committed(db,tx=>tx.db.selectFrom("audit_logs").select("action")
  .where("project_id","=",projectId).where("environment","=","test").where("action","in",["case.import","case.replay"]).execute());
async function expectHistoryGap(accountId:string,priorSuccess:Date|null) {
  expect(await coverageAssignments(accountId)).toEqual([{actor_ref:"operator",reason_code:"provider_history_evidence_blocked"}]);
  const row=await coverageRow(accountId);
  expect(row).toMatchObject({last_error_code:"history_evidence_blocked",last_success_at:priorSuccess,lease_owner:null});
  const retry=row.lease_until!.getTime()-Date.now();
  expect(retry).toBeGreaterThan(3500000);
  expect(retry).toBeLessThanOrEqual(3600000);
}

test.each(["open-first","lost-first"] as const)("Owner correction F3 %s mixed distinct revisions block the whole page and allow unrelated accounts to advance",async order=>{
  const a=await capturedPayment(true);
  await releaseObservationGaps();
  const b=await capturedPayment(true,a.binding);
  const first=historyEvidence(a.binding,a.capture);
  const second:CaseEvidence={...first,revision:"2",state:"lost",resolution:"verified-loss"};
  const unrelated=historyEvidence(b.binding,b.capture,"unrelated-case");
  let records=order==="open-first"?[unrelated,first,second]:[unrelated,second,first];
  let reads=0,revisits=0;
  const reader:QualifiedHistory={async readPage(){reads++;return historyPage(records);},
    async readCase(){revisits++;return {kind:"evidence",evidence:second};}};
  const initial=await ownerFinancial(a.payment.id),other=await ownerFinancial(b.payment.id);
  for(let i=0;i<3;i++){
    expect((await ownerSweep(reader)).partialFailures).toBeGreaterThan(0);
    expect(await ownerFinancial(a.payment.id)).toEqual(initial);
    expect(await ownerFinancial(b.payment.id)).toEqual(other);
    expect(await historyCursor(a.binding.accountId)).toBeUndefined();
    expect(await caseImportAudits()).toEqual([]);
    expect(await historyHealth()).toEqual({accounts:1,incomplete:1,gaps:1});
    await expectHistoryGap(a.binding.accountId,null);
  }
  expect(reads).toBe(3);expect(revisits).toBe(0);
  const separate=await account("test");
  await insert(h.client,schema,"credential_versions",{id:id(),project_id:projectId,environment:"test",account_id:separate,purpose:"api",version:1,source:"environment",activated_at:new Date()});
  // Do not reset the blocked account's retry lease: the other account can finish.
  const runtime=setup(async()=>{throw Error("unexpected transport");},{qualifiedCaseHistory:{async readPage(input){
    expect(input.binding.accountId).toBe(separate);return historyPage([]);
  }}});
  try{await runtime.reconcile();}finally{await runtime.close();}
  expect(await historyCursor(separate)).toMatchObject({cursor_value:null,watermark:expect.any(Date)});
  expect(await historyHealth()).toEqual({accounts:2,incomplete:1,gaps:1});
  // A corrected, single-revision snapshot can commit both actual cases after restart.
  records=[unrelated,first];
  await h.client.query(`update ${schema}.job_leases set lease_until=clock_timestamp()-interval '1 second',started_at=clock_timestamp()-interval '5 seconds' where job_key=$1 or job_key like 'resource:%'`,["coverage:case-history:"+a.binding.accountId]);
  const freshPool=new Pool({connectionString:h.databaseUrl,max:2,options:`-c role=${roles.runtime}`});
  const fresh=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",database:freshPool,schema}));
  const restarted=slice2Runtime(fresh,scope(),{policy:{destination:"synthetic",assignee:"operator"},resolvePayment:async()=>{throw Error("unexpected transport");},
    destinations:new Map([["synthetic",async()=>{}]]),paused:()=>false,otherMoney:noop,subscriptions:noop,cleanup:noop,
    readNonPayment:async()=>({kind:"review"}),qualifiedCaseHistory:reader});
  try{
    expect((await restarted.recoveryHealth(60000)).coverage.gaps).toBe(1);
    await restarted.reconcile();
  }finally{await restarted.close();await fresh.close();await freshPool.end();}
  for(const p of [a,b]){
    const applied=await ownerFinancial(p.payment.id);
    expect(applied.cases).toHaveLength(1);
    expect(applied.cases[0]).toMatchObject({state:"open"});
    expect(applied.lot).toEqual([{remaining_units:"100",held_at:expect.any(Date)}]);
    expect(applied.hooks).toHaveLength(1);
  }
  expect(await historyCursor(a.binding.accountId)).toMatchObject({cursor_value:null,watermark:expect.any(Date)});
  expect(await historyHealth()).toEqual({accounts:2,incomplete:0,gaps:0});
  expect(await coverageAssignments(a.binding.accountId)).toHaveLength(1);
  expect(await caseImportAudits()).toEqual([{action:"case.import"},{action:"case.import"}]);
},30000);

test("Owner correction F3 identical revision replay retains one hold and one change hook",async()=>{
  const {binding,capture,payment}=await capturedPayment(true);
  const evidence=historyEvidence(binding,capture);
  const reader:QualifiedHistory={async readPage(){return historyPage([evidence,evidence]);}};
  const before=await ownerFinancial(payment.id);
  await ownerSweep(reader);
  const after=await ownerFinancial(payment.id);
  expect(after.cases).toHaveLength(1);
  expect(after.cases[0]).toMatchObject({state:"open"});
  expect(after.lot).toEqual([{remaining_units:"100",held_at:expect.any(Date)}]);
  expect(after.receipts).toEqual(before.receipts);
  expect(after.transitions.map(t=>t.kind).sort()).toEqual(["case_transition","credit_hold"]);
  expect(after.hooks).toHaveLength(1);
  await ownerSweep(reader);await ownerSweep(reader);
  expect(await ownerFinancial(payment.id)).toEqual(after);
  const audits=await caseImportAudits();
  expect(audits.filter(a=>a.action==="case.import")).toHaveLength(1);
  expect(audits.filter(a=>a.action==="case.replay")).toHaveLength(5);
  expect(await historyCursor(binding.accountId)).toMatchObject({cursor_value:null,watermark:expect.any(Date)});
  expect(await historyHealth()).toEqual({accounts:1,incomplete:0,gaps:0});
  expect(await coverageAssignments(binding.accountId)).toEqual([]);
},30000);

test.each(["absent","unsupported"] as const)("Owner correction F3 %s case lookup records a gap until claimed loss and verified history progress",async mode=>{
  const {binding,capture,payment}=await capturedPayment(true);
  const first={...historyEvidence(binding,capture),deadline:new Date(Date.now()-1000)};
  const second:CaseEvidence={...first,revision:"2",state:"lost",resolution:"verified-loss"};
  await ownerSweep({async readPage(){return historyPage([first]);}});
  const before=await ownerFinancial(payment.id),caseId=before.cases[0]!.id;
  const prior=await historyCursor(binding.accountId),success=(await coverageRow(binding.accountId)).last_success_at;
  expect(prior?.watermark).toBeInstanceOf(Date);expect(success).toBeInstanceOf(Date);
  const due=()=>h.client.query(`update ${schema}.adjustment_cases set next_reconcile_at=clock_timestamp()-interval '1 second' where id=$1 and resolution is null`,[caseId]);
  let available=false,lookups=0;
  const readCase:NonNullable<QualifiedHistory["readCase"]>=async()=>{
    lookups++;return available?{kind:"evidence",evidence:second}:{kind:"unsupported"};
  };
  const listing:QualifiedHistory={async readPage(){return historyPage([second]);}};
  const reader:QualifiedHistory={...listing,...(mode==="unsupported"?{readCase}:{})};
  for(let i=0;i<6 && (await historyHealth()).gaps===0;i++){await due();await ownerSweep(reader);}
  await h.client.query(`update ${schema}.adjustment_cases set next_reconcile_at=clock_timestamp()+interval '1 hour' where id=$1`,[caseId]);
  // The case's own retry remains in the future; force three account-page
  // retries without changing the local claim, so the gap cooldown is meaningful.
  for(let i=0;i<3;i++){
    expect((await ownerSweep(reader)).partialFailures).toBeGreaterThan(0);
    await expectHistoryGap(binding.accountId,success);
  }
  expect(lookups>0).toBe(mode==="unsupported");
  expect(await ownerFinancial(payment.id)).toEqual(before);
  expect(await historyCursor(binding.accountId)).toEqual(prior);
  expect(await historyHealth()).toEqual({accounts:1,incomplete:1,gaps:1});
  await expectHistoryGap(binding.accountId,success);
  expect(await caseImportAudits()).toEqual([{action:"case.import"}]);
  const assigned=await h.client.query<{assigned_to:string;deadline:Date}>(`select assigned_to,deadline from ${schema}.adjustment_cases where id=$1`,[caseId]);
  expect(assigned.rows).toEqual([{assigned_to:"operator",deadline:first.deadline}]);
  // Re-enable actual qualified lookup without allowing history to clear the gap yet.
  available=true;await due();await releaseObservationGaps();
  await h.client.query(`update ${schema}.job_leases set lease_until=clock_timestamp()+interval '1 hour' where job_key=$1`,["coverage:case-history:"+binding.accountId]);
  const runtime=setup(async()=>{throw Error("unexpected transport");},{qualifiedCaseHistory:{...listing,readCase}});
  try{await runtime.reconcile();}finally{await runtime.close();}
  const after=await ownerFinancial(payment.id);
  expect(after.cases[0]).toMatchObject({state:"lost",resolution:"verified-loss",assigned_to:"operator",deadline:first.deadline});
  expect(after.lot).toEqual([{remaining_units:"80",held_at:null}]);
  expect(after.receipts).toEqual(before.receipts);
  expect(after.hooks).toHaveLength(2);
  expect(after.transitions.filter(t=>t.kind==="case_loss_assessed")).toHaveLength(1);
  expect(await historyCursor(binding.accountId)).toEqual(prior);
  expect(await historyHealth()).toEqual({accounts:1,incomplete:1,gaps:1});
  await ownerSweep({...listing,readCase});await ownerSweep({...listing,readCase});
  expect(await ownerFinancial(payment.id)).toEqual(after);
  expect((await historyCursor(binding.accountId))!.watermark!.getTime()).toBeGreaterThan(prior!.watermark!.getTime());
  expect(await historyHealth()).toEqual({accounts:1,incomplete:0,gaps:0});
  expect(await coverageAssignments(binding.accountId)).toHaveLength(1);
  const debits=await h.client.query<{delta:string}>(`select l.delta from ${schema}.credit_ledger_entries l join ${schema}.credit_buckets b on b.id=l.bucket_id where b.payment_id=$1 and l.delta<0`,[payment.id]);
  expect(debits.rows).toEqual([{delta:"-20"}]);
},30000);

test("Owner correction F3 active claim, transport outage and stale lookup cannot invent unsupported coverage",async()=>{
  const {binding,capture,payment}=await capturedPayment(true);
  const first=historyEvidence(binding,capture);
  const second:CaseEvidence={...first,revision:"2",state:"lost",resolution:"verified-loss"};
  await ownerSweep({async readPage(){return historyPage([first]);}});
  const before=await ownerFinancial(payment.id),caseId=before.cases[0]!.id;
  const prior=await historyCursor(binding.accountId);
  const owner=id();
  await h.client.query(`update ${schema}.adjustment_cases set lease_owner=$1,lease_until=clock_timestamp()+interval '1 hour' where id=$2`,[owner,caseId]);
  expect((await ownerSweep({async readPage(){return historyPage([second]);}})).partialFailures).toBeGreaterThan(0);
  expect(await coverageAssignments(binding.accountId)).toEqual([]);
  expect(await historyCursor(binding.accountId)).toEqual(prior);
  expect(await ownerFinancial(payment.id)).toEqual(before);
  let mode:"outage"|"expired"|"rotated"|"available"="outage",reads=0;
  const reader:QualifiedHistory={async readPage(){return historyPage([second]);},async readCase(){
    reads++;
    if(mode==="outage")throw Error("synthetic outage");
    if(mode==="expired")await h.client.query(`update ${schema}.adjustment_cases set lease_until=clock_timestamp()-interval '1 second' where id=$1`,[caseId]);
    if(mode==="rotated")await h.client.query(`update ${schema}.credential_versions set revoked_at=clock_timestamp() where account_id=$1`,[binding.accountId]);
    return mode==="available"?{kind:"evidence",evidence:second}:{kind:"unsupported"};
  }};
  const caseOnly=async()=>{
    await releaseObservationGaps();
    await h.client.query(`update ${schema}.adjustment_cases set lease_until=clock_timestamp()-interval '1 second',next_reconcile_at=clock_timestamp()-interval '1 second' where id=$1`,[caseId]);
    await h.client.query(`update ${schema}.job_leases set lease_until=clock_timestamp()+interval '1 hour' where job_key=$1`,["coverage:case-history:"+binding.accountId]);
    const runtime=setup(async()=>{throw Error("unexpected transport");},{qualifiedCaseHistory:reader});
    try{await runtime.reconcile();}finally{await runtime.close();}
  };
  for(mode of ["outage","expired","rotated"] as const){
    await caseOnly();
    if(mode==="rotated")await h.client.query(`update ${schema}.credential_versions set revoked_at=null where account_id=$1`,[binding.accountId]);
    // Release the expired observation (or model expiry after credential rotation).
    await h.client.query(`update ${schema}.adjustment_cases set lease_until=clock_timestamp()-interval '1 second',next_reconcile_at=clock_timestamp()+interval '1 hour' where id=$1`,[caseId]);
    expect((await ownerSweep(reader)).partialFailures).toBeGreaterThan(0);
    expect(await historyCursor(binding.accountId)).toEqual(prior);
    expect(await ownerFinancial(payment.id)).toEqual(before);
    expect(await coverageAssignments(binding.accountId)).toEqual([]);
    expect((await historyHealth()).gaps).toBe(0);
  }
  expect(reads).toBe(3);
  mode="available";await caseOnly();await ownerSweep(reader);
  expect((await ownerFinancial(payment.id)).lot).toEqual([{remaining_units:"80",held_at:null}]);
  expect(await historyHealth()).toEqual({accounts:1,incomplete:0,gaps:0});
},30000);

test("Owner correction F3 overdue local reminder preserves explicit unsupported lookup until the page records its gap",async()=>{
  const {binding,capture,payment}=await capturedPayment(true);
  const first={...historyEvidence(binding,capture),deadline:new Date(Date.now()+5000)};
  const second:CaseEvidence={...first,revision:"2",state:"lost",resolution:"verified-loss"};
  await ownerSweep({async readPage(){return historyPage([first]);}});
  const before=await ownerFinancial(payment.id),caseId=before.cases[0]!.id;
  const prior=await historyCursor(binding.accountId),success=(await coverageRow(binding.accountId)).last_success_at;
  let outage=false;
  const reader:QualifiedHistory={async readPage(){return historyPage([second]);},async readCase(){
    if(outage)throw Error("synthetic lookup outage");
    return {kind:"unsupported"};
  }};
  await releaseObservationGaps();
  await h.client.query(`update ${schema}.job_leases set lease_until=clock_timestamp()+interval '1 hour' where job_key=$1`,["coverage:case-history:"+binding.accountId]);
  await h.client.query(`update ${schema}.adjustment_cases set next_reconcile_at=clock_timestamp()-interval '1 second' where id=$1`,[caseId]);
  const sweep=async()=>{
    const runtime=setup(async()=>{throw Error("unexpected transport");},{qualifiedCaseHistory:reader});
    try{await runtime.reconcile();}finally{await runtime.close();}
  };
  await sweep();
  const local=()=>committed(db,tx=>tx.db.selectFrom("adjustment_cases").select(["last_error_code","next_reconcile_at","assigned_to","deadline"]).where("id","=",caseId).executeTakeFirstOrThrow());
  expect(await local()).toMatchObject({last_error_code:"history_lookup_unsupported",assigned_to:"operator",deadline:first.deadline});
  expect((await local()).next_reconcile_at!.getTime()).toBeGreaterThan(first.deadline.getTime());
  expect(await h.client.query(`select id from ${schema}.audit_logs where resource_ref=$1 and action='case.review.overdue'`,[caseId])).toMatchObject({rowCount:0});
  // Cross the urgent deadline while the provider check is still not due.
  await new Promise<void>(resolve=>setTimeout(resolve,Math.max(0,first.deadline.getTime()-Date.now()+100)));
  await sweep();
  expect(await local()).toMatchObject({last_error_code:"history_lookup_unsupported",assigned_to:"operator",deadline:first.deadline});
  expect(await h.client.query(`select id from ${schema}.audit_logs where resource_ref=$1 and action='case.review.overdue'`,[caseId])).toMatchObject({rowCount:1});
  // A transport outage after the explicit unsupported response is not proof
  // that the lookup capability has returned; preserve the pending disposition.
  outage=true;await releaseObservationGaps();
  await h.client.query(`update ${schema}.job_leases set lease_until=clock_timestamp()+interval '1 hour' where job_key=$1`,["coverage:case-history:"+binding.accountId]);
  await h.client.query(`update ${schema}.adjustment_cases set next_reconcile_at=clock_timestamp()-interval '1 second' where id=$1`,[caseId]);
  await sweep();
  expect(await local()).toMatchObject({last_error_code:"history_lookup_unsupported"});
  expect((await ownerSweep(reader)).partialFailures).toBeGreaterThan(0);
  await expectHistoryGap(binding.accountId,success);
  expect(await ownerFinancial(payment.id)).toEqual(before);
  expect(await historyCursor(binding.accountId)).toEqual(prior);
},30000);

test("Owner correction F3 credential rotation during blocked page rollback cannot assign stale evidence",async()=>{
  const {binding,capture,payment}=await capturedPayment(true);
  const first=historyEvidence(binding,capture);
  const prior=await ownerFinancial(payment.id);
  const reader:CaseHistoryReader={qualified:true,async readPage(){return historyPage([first]);},
    async importCase(){
      await h.client.query(`update ${schema}.credential_versions set revoked_at=clock_timestamp() where account_id=$1`,[binding.accountId]);
      return "blocked";
    }};
  await releaseObservationGaps();
  expect((await historySweep(reader)).partialFailures).toBeGreaterThan(0);
  expect(await coverageAssignments(binding.accountId)).toEqual([]);
  expect(await historyCursor(binding.accountId)).toBeUndefined();
  expect(await ownerFinancial(payment.id)).toEqual(prior);
  expect((await historyHealth()).gaps).toBe(0);
},30000);

/** Keep the completed watermark, fixed continuation, and financial history distinct. */
async function fixedSnapshotFixture(knownEarlier=false) {
  const a=await capturedPayment(true);
  await releaseObservationGaps();
  const b=await capturedPayment(true,a.binding);
  const earlier=historyEvidence(a.binding,a.capture);
  const current:CaseEvidence={...earlier,revision:"2"};
  await ownerSweep({async readPage(){return historyPage([knownEarlier?earlier:current]);}});
  const initial=await ownerFinancial(a.payment.id);
  const caseId=initial.cases[0]!.id;
  if(knownEarlier){
    let reads=0;
    await fixedCaseRead(a.binding.accountId,caseId,{async readPage(){throw Error("unexpected history read");},
      async readCase(){reads++;return {kind:"evidence",evidence:current};}});
    expect(reads).toBe(1);
    expect((await ownerFinancial(a.payment.id)).hooks).toHaveLength(2);
  }
  const complete=await historyCursor(a.binding.accountId);
  const success=(await coverageRow(a.binding.accountId)).last_success_at;
  expect(complete).toMatchObject({cursor_value:null,watermark:expect.any(Date)});
  expect(success).toBeInstanceOf(Date);
  const through=new Date();
  await ownerSweep({async readPage(){return {kind:"page",records:[],nextCursor:"fixed-page-two",coveredThrough:through};}});
  const cursor=await historyCursor(a.binding.accountId);
  expect(cursor).toEqual({cursor_value:JSON.stringify({version:1,cursor:"fixed-page-two",through:through.toISOString()}),watermark:complete!.watermark});
  expect((await coverageRow(a.binding.accountId)).last_success_at).toEqual(success);
  return {a,b,earlier,current,caseId,through,cursor,success,unrelated:historyEvidence(b.binding,b.capture,"fixed-unrelated")};
}

async function fixedCaseRead(accountId:string,caseId:string,reader:QualifiedHistory) {
  // Exercise an actual case claim separately from the shared account's page admission.
  await releaseObservationGaps();
  await h.client.query(`update ${schema}.job_leases set lease_until=clock_timestamp()+interval '1 hour' where job_key=$1`,["coverage:case-history:"+accountId]);
  await h.client.query(`update ${schema}.adjustment_cases set next_reconcile_at=clock_timestamp()-interval '1 second' where id=$1`,[caseId]);
  const runtime=setup(async()=>{throw Error("unexpected transport");},{qualifiedCaseHistory:reader});
  try{return await runtime.reconcile();}finally{await runtime.close();}
}

async function fixedFinancial(paymentId:string) {
  // Include every fact and the actual credit ledger, not just projected balances.
  const facts=(await h.client.query<{id:string;kind:string;fact_key:string;facts:unknown}>(
    `select id,kind,fact_key,facts from ${schema}.payment_events where payment_id=$1 order by id`,[paymentId])).rows;
  const ledger=(await h.client.query<{id:string;kind:string;delta:string}>(
    `select l.id,l.kind,l.delta from ${schema}.credit_ledger_entries l join ${schema}.credit_buckets b on b.id=l.bucket_id where b.payment_id=$1 order by l.id`,[paymentId])).rows;
  return {...await ownerFinancial(paymentId),facts,ledger};
}

function fixedSecondPage(through:Date,records:readonly CaseEvidence[]) {
  return {kind:"page" as const,records,nextCursor:null,coveredThrough:through};
}

test.each([
  {order:"unrelated-first",lookup:false},{order:"older-first",lookup:false},
  {order:"unrelated-first",lookup:true},{order:"older-first",lookup:true}
] as const)("Owner correction 02 fixed snapshot $order lookup=$lookup blocks repeat and commits repaired page once",async ({order,lookup})=>{
  const {a,b,earlier,current,caseId,through,cursor,success,unrelated}=await fixedSnapshotFixture();
  const before=await fixedFinancial(a.payment.id),other=await fixedFinancial(b.payment.id);
  expect(before.cases[0]).toMatchObject({state:"open"});
  expect(before.lot).toEqual([{remaining_units:"100",held_at:expect.any(Date)}]);
  const records=(e:CaseEvidence)=>order==="unrelated-first"?[unrelated,e]:[e,unrelated];
  let repaired=false,lookups=0;
  const requests:(string|null)[]=[];
  const reader:QualifiedHistory={async readPage({cursor:remoteCursor}){
    requests.push(remoteCursor);
    return remoteCursor===null?historyPage([]):fixedSecondPage(through,records(repaired?current:earlier));
  },...(lookup?{async readCase(){lookups++;return {kind:"evidence" as const,evidence:current};}}:{})};
  for(let i=0;i<3;i++){
    if(lookup)await fixedCaseRead(a.binding.accountId,caseId,reader);
    expect((await ownerSweep(reader)).partialFailures).toBeGreaterThan(0);
    expect(await historyCursor(a.binding.accountId)).toEqual(cursor);
    expect(await fixedFinancial(a.payment.id)).toEqual(before);
    expect(await fixedFinancial(b.payment.id)).toEqual(other);
    expect(await historyHealth()).toEqual({accounts:1,incomplete:1,gaps:1});
    await expectHistoryGap(a.binding.accountId,success);
  }
  expect(requests).toEqual(["fixed-page-two","fixed-page-two","fixed-page-two"]);
  expect(lookups).toBe(lookup?3:0);
  const audits=await caseImportAudits();
  expect(audits.filter(x=>x.action==="case.import")).toHaveLength(1);
  expect(audits.filter(x=>x.action==="case.replay")).toHaveLength(lookup?3:0);

  // The blocked account stays in its one-hour cooldown while an unrelated merchant advances.
  const separate=await account("test");
  await insert(h.client,schema,"credential_versions",{id:id(),project_id:projectId,environment:"test",account_id:separate,purpose:"api",version:1,source:"environment",activated_at:new Date()});
  const separateRuntime=setup(async()=>{throw Error("unexpected transport");},{qualifiedCaseHistory:{async readPage(input){
    expect(input.binding.accountId).toBe(separate);return historyPage([]);
  }}});
  try{await separateRuntime.reconcile();}finally{await separateRuntime.close();}
  expect(await historyCursor(separate)).toMatchObject({cursor_value:null,watermark:expect.any(Date)});
  expect(await historyHealth()).toEqual({accounts:2,incomplete:1,gaps:1});
  expect(await historyCursor(a.binding.accountId)).toEqual(cursor);
  repaired=true;
  // Force only the blocked account's retry; the corrected continuation retains the original boundary.
  await h.client.query(`update ${schema}.job_leases set lease_until=clock_timestamp()-interval '1 second',started_at=clock_timestamp()-interval '5 seconds' where job_key=$1 or job_key like 'resource:%'`,["coverage:case-history:"+a.binding.accountId]);
  const repairRuntime=setup(async()=>{throw Error("unexpected transport");},{qualifiedCaseHistory:reader});
  try{await repairRuntime.reconcile();}finally{await repairRuntime.close();}
  expect(requests).toEqual(["fixed-page-two","fixed-page-two","fixed-page-two","fixed-page-two"]);
  expect(await historyCursor(a.binding.accountId)).toEqual({cursor_value:null,watermark:through});
  expect(await historyHealth()).toEqual({accounts:2,incomplete:0,gaps:0});
  expect(await fixedFinancial(a.payment.id)).toEqual(before);
  const applied=await fixedFinancial(b.payment.id);
  expect(applied.cases).toHaveLength(1);
  expect(applied.cases[0]).toMatchObject({state:"open"});
  expect(applied.lot).toEqual([{remaining_units:"100",held_at:expect.any(Date)}]);
  expect(applied.receipts).toEqual(other.receipts);
  expect(applied.ledger).toEqual(other.ledger);
  expect(applied.transitions.map(t=>t.kind).sort()).toEqual(["case_transition","credit_hold"]);
  expect(applied.hooks).toHaveLength(1);
  expect(await coverageAssignments(a.binding.accountId)).toHaveLength(1);
  // Overlap replays the complete, repaired page without new effects.
  await h.client.query(`update ${schema}.job_leases set lease_until=clock_timestamp()-interval '1 second',started_at=clock_timestamp()-interval '5 seconds' where job_key=$1 or job_key like 'resource:%'`,["coverage:case-history:"+a.binding.accountId]);
  const overlap=setup(async()=>{throw Error("unexpected transport");},{qualifiedCaseHistory:{async readPage(input){
    expect(input.binding.accountId).toBe(a.binding.accountId);expect(input.cursor).toBeNull();return historyPage(records(current));
  }}});
  try{await overlap.reconcile();}finally{await overlap.close();}
  expect(await fixedFinancial(a.payment.id)).toEqual(before);
  expect(await fixedFinancial(b.payment.id)).toEqual(applied);
  expect((await caseImportAudits()).filter(x=>x.action==="case.import")).toHaveLength(2);
  expect(await historyHealth()).toEqual({accounts:2,incomplete:0,gaps:0});
},30000);

test.each(["current","known-older"] as const)("Owner correction 02 fixed snapshot %s exact replay remains safe",async mode=>{
  const {a,b,earlier,current,through,unrelated}=await fixedSnapshotFixture(mode==="known-older");
  const before=await fixedFinancial(a.payment.id),other=await fixedFinancial(b.payment.id);
  const old=mode==="known-older"?earlier:current;
  const beforeAudits=await caseImportAudits();
  const reader:QualifiedHistory={async readPage({cursor}){
    expect(cursor).toBe("fixed-page-two");return fixedSecondPage(through,[old,unrelated]);
  }};
  expect((await ownerSweep(reader)).partialFailures).toBe(0);
  expect(await historyCursor(a.binding.accountId)).toEqual({cursor_value:null,watermark:through});
  expect(await fixedFinancial(a.payment.id)).toEqual(before);
  const applied=await fixedFinancial(b.payment.id);
  expect(applied.cases).toHaveLength(1);expect(applied.hooks).toHaveLength(1);
  expect(applied.receipts).toEqual(other.receipts);expect(applied.ledger).toEqual(other.ledger);
  expect(await historyHealth()).toEqual({accounts:1,incomplete:0,gaps:0});
  expect(await coverageAssignments(a.binding.accountId)).toEqual([]);
  const afterAudits=await caseImportAudits();
  expect(afterAudits.filter(x=>x.action==="case.import")).toHaveLength(beforeAudits.filter(x=>x.action==="case.import").length+1);
  expect(afterAudits.filter(x=>x.action==="case.replay")).toHaveLength(beforeAudits.filter(x=>x.action==="case.replay").length+1);
},30000);

test.each(["same-conflict","newer-no-lookup"] as const)("Owner correction 02 fixed snapshot %s still blocks",async mode=>{
  const {a,b,current,through,cursor,success,unrelated}=await fixedSnapshotFixture();
  const candidate:CaseEvidence=mode==="same-conflict"?{...current,amountMinor:21n}:{...current,revision:"3"};
  const before=await fixedFinancial(a.payment.id),other=await fixedFinancial(b.payment.id);
  const reader:QualifiedHistory={async readPage(){return fixedSecondPage(through,[unrelated,candidate]);}};
  for(let i=0;i<2;i++){
    expect((await ownerSweep(reader)).partialFailures).toBeGreaterThan(0);
    expect(await historyCursor(a.binding.accountId)).toEqual(cursor);
    expect(await fixedFinancial(a.payment.id)).toEqual(before);expect(await fixedFinancial(b.payment.id)).toEqual(other);
    await expectHistoryGap(a.binding.accountId,success);
  }
  expect(await caseImportAudits()).toEqual([{action:"case.import"}]);
  expect(await historyHealth()).toEqual({accounts:1,incomplete:1,gaps:1});
},30000);

test("Owner correction 02 fixed snapshot live claim defers, expired claim blocks without touching its generation",async()=>{
  const {a,b,earlier,caseId,through,cursor,success,unrelated}=await fixedSnapshotFixture();
  const before=await fixedFinancial(a.payment.id),other=await fixedFinancial(b.payment.id);
  const owner=id(),leaseUntil=new Date(Date.now()+3600000);
  await h.client.query(`update ${schema}.adjustment_cases set lease_owner=$1,lease_until=$2 where id=$3`,[owner,leaseUntil,caseId]);
  const authority=()=>committed(db,tx=>tx.db.selectFrom("adjustment_cases").select(["lease_owner","lease_until","generation"]).where("id","=",caseId).executeTakeFirstOrThrow());
  const active=await authority();
  const reader:QualifiedHistory={async readPage(){return fixedSecondPage(through,[unrelated,earlier]);}};
  expect((await ownerSweep(reader)).partialFailures).toBeGreaterThan(0);
  expect(await authority()).toEqual(active);expect(await coverageAssignments(a.binding.accountId)).toEqual([]);
  expect((await historyHealth()).gaps).toBe(0);expect(await historyCursor(a.binding.accountId)).toEqual(cursor);
  expect(await fixedFinancial(a.payment.id)).toEqual(before);expect(await fixedFinancial(b.payment.id)).toEqual(other);
  await h.client.query(`update ${schema}.adjustment_cases set lease_until=clock_timestamp()-interval '1 second' where id=$1`,[caseId]);
  const expired=await authority();expect(expired.generation).toBe(active.generation);
  expect((await ownerSweep(reader)).partialFailures).toBeGreaterThan(0);
  expect(await authority()).toEqual(expired);
  await expectHistoryGap(a.binding.accountId,success);
  expect(await historyCursor(a.binding.accountId)).toEqual(cursor);
  expect(await fixedFinancial(a.payment.id)).toEqual(before);expect(await fixedFinancial(b.payment.id)).toEqual(other);
  expect(await historyHealth()).toEqual({accounts:1,incomplete:1,gaps:1});
},30000);

test("Owner correction 02 older case-specific claimed lookup remains deferred, not a history assignment",async()=>{
  const {a,earlier,caseId,cursor}=await fixedSnapshotFixture();
  const before=await fixedFinancial(a.payment.id);
  let lookups=0;
  const report=await fixedCaseRead(a.binding.accountId,caseId,{async readPage(){throw Error("unexpected page");},
    async readCase(){lookups++;return {kind:"evidence",evidence:earlier};}});
  expect(lookups).toBe(1);expect(report.partialFailures).toBeGreaterThan(0);
  expect(await fixedFinancial(a.payment.id)).toEqual(before);
  expect(await historyCursor(a.binding.accountId)).toEqual(cursor);
  expect(await coverageAssignments(a.binding.accountId)).toEqual([]);
  expect((await historyHealth()).gaps).toBe(0);
  expect(await caseImportAudits()).toEqual([{action:"case.import"}]);
},30000);

test.each(["credential","coverage-owner"] as const)("Owner correction 02 fixed snapshot %s changed during page lock prevents stale gap",async mode=>{
  const {a,b,earlier,through,cursor,unrelated}=await fixedSnapshotFixture();
  const before=await fixedFinancial(a.payment.id),other=await fixedFinancial(b.payment.id);
  await releaseObservationGaps();
  const blocker=await pool.connect(),replacement=await h.connect(),successor=id();
  const blockerPid=(await blocker.query<{pid:number}>("select pg_backend_pid() as pid")).rows[0]!.pid;
  const replacementPid=(await replacement.query<{pid:number}>("select pg_backend_pid() as pid")).rows[0]!.pid;
  const waitFor=async(testBlocked:()=>Promise<boolean>)=>{
    const end=Date.now()+5000;
    for(;;){if(await testBlocked())return;if(Date.now()>=end)throw Error("Expected PostgreSQL lock barrier");await new Promise<void>(resolve=>setTimeout(resolve,10));}
  };
  let sweep:ReturnType<ReturnType<typeof setup>["reconcile"]>|undefined;
  let takeover:Promise<unknown>|undefined;
  const runtime=setup(async()=>{throw Error("unexpected transport");},{qualifiedCaseHistory:{async readPage(){
    return fixedSecondPage(through,[unrelated,earlier]);
  }}});
  try{
    await blocker.query("begin");
    await blocker.query(`select id from ${schema}.customers where id=$1 for update`,[a.payment.customer_id]);
    sweep=runtime.reconcile();
    // Observe the actual page transaction waiting on the customer parent. At this point
    // it has checked credentials and holds job/coverage fences but has not classified evidence.
    await waitFor(async()=>(await h.client.query<{blocked:boolean}>(
      "select exists(select 1 from pg_stat_activity where $1::int=any(pg_blocking_pids(pid))) as blocked",[blockerPid])).rows[0]!.blocked);
    if(mode==="credential"){
      await replacement.query(`update ${schema}.credential_versions set revoked_at=clock_timestamp() where account_id=$1`,[a.binding.accountId]);
    }else{
      takeover=replacement.query(`update ${schema}.job_leases set generation=generation+1,lease_owner=$1,lease_until=clock_timestamp()+interval '90 seconds' where job_key=$2`,[successor,"coverage:case-history:"+a.binding.accountId]);
      await waitFor(async()=>(await h.client.query<{blocked:boolean}>("select cardinality(pg_blocking_pids($1))>0 as blocked",[replacementPid])).rows[0]!.blocked);
    }
    await blocker.query("commit");
    expect((await sweep).partialFailures).toBeGreaterThan(0);
    await takeover;
    expect(await coverageAssignments(a.binding.accountId)).toEqual([]);
    expect(await historyCursor(a.binding.accountId)).toEqual(cursor);
    expect(await fixedFinancial(a.payment.id)).toEqual(before);expect(await fixedFinancial(b.payment.id)).toEqual(other);
    expect((await historyHealth()).gaps).toBe(0);
    if(mode==="coverage-owner")expect((await coverageRow(a.binding.accountId)).lease_owner).toBe(successor);
  }finally{
    await blocker.query("rollback");blocker.release();
    await sweep;await takeover;await h.close(replacement);await runtime.close();
  }
},30000);
