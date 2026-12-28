import { Pool, type Client } from "pg";
import { afterAll,afterEach,beforeAll,beforeEach,expect,test,vi } from "vitest";
import { parseConfig } from "../../src/foundation/config";
import { createDatabaseClientFromConfig,type DatabaseClient,type PgPoolLike,type PgQueryConfig } from "../../src/infra/database/client";
import type { DatabaseSchema } from "../../src/infra/database/schema";
import { runTransaction,type DatabaseTransaction } from "../../src/infra/database/transaction";
import { generateUuidV7 as id } from "../../src/infra/database/uuid";
import { claimCommand,releaseCommand,renewCommand,completeLocalCommand,preparePossibleSend,completeRecoveredCommand } from "../../src/orchestration/idempotency/commands";
import { reservePlanRevision,type PlanReservationContext } from "../../src/orchestration/plans/reservation";
import { preparePlanRevision,loadPreparedPlanRevision } from "../../src/orchestration/plans/preparation";
import { bindPlanRevision,loadBoundPlanRevision } from "../../src/orchestration/plans/binding";
import { planReservationCommand,snapshotReservationApproval,type PlanReservationApproval,type PlanReservationScope } from "../../src/orchestration/plans/reservation-intent";
import { persistPlanRevision } from "../../src/domain/subscriptions/plans";
import { asRole,financialGraph,insert,insertGraph,installBindingSchema,provision,roles } from "./owner-integration-fixtures";
import { closeSuiteResources,trackPoolRemovals,type PoolRemovals } from "./pool-cleanup";
import { startPostgres,type PostgresHarness } from "./postgres";
type Db=DatabaseClient<DatabaseSchema>;type Tx=DatabaseTransaction<DatabaseSchema>;
const schema="plan_binding_test";
let h:PostgresHarness, project:string,a:Db,b:Db,poolA:Pool,poolB:Pool,trackA:PoolRemovals,trackB:PoolRemovals;
function database(p:Pool|PgPoolLike){return createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",database:p,schema}));}
// B1 has no provider capability; enforce zero fetch calls even on failure/rollback/replay.
beforeEach(()=>{vi.spyOn(globalThis,"fetch").mockImplementation(async()=>{throw Error("unexpected provider access");});});
afterEach(()=>{try{expect(globalThis.fetch).not.toHaveBeenCalled();}finally{vi.restoreAllMocks();}});
beforeAll(async()=>{
  h=await startPostgres();await provision(h);await installBindingSchema(h,schema);
  project=(await h.client.query<{id:string}>(`SELECT id FROM ${schema}.projects`)).rows[0]!.id;
  const pool=(name:string)=>new Pool({connectionString:h.databaseUrl,max:1,options:`-c role=${roles.runtime}`,application_name:name});
  poolA=pool("binding-a");poolB=pool("binding-b");trackA=trackPoolRemovals(poolA);trackB=trackPoolRemovals(poolB);a=database(poolA);b=database(poolB);
  await insertGraph(h.client,schema,financialGraph(project));
});
afterAll(async()=>{
  const errors:unknown[]=[];
  for(const r of [{label:"binding-a",database:a,pool:poolA,removals:trackA},{label:"binding-b",database:b,pool:poolB,removals:trackB},{label:"binding-server",harness:h}])
    try{await closeSuiteResources(r);}catch(e){errors.push(e);}
  if(errors.length)throw new AggregateError(errors);
});
async function tx<T>(db:Db,work:(t:Tx)=>Promise<T>){const r=await runTransaction(db,work);if(r.status!=="committed")throw r.error;expect(r.cleanupFailed).toBe(false);return r.value;}
async function fixture(successor=false,environment:"test"|"live"="test"){
  const scope:PlanReservationScope={projectId:project,environment,accountId:id(),provider:"stripe",merchantRef:id(),installationId:"installed",operatorId:"staff-a"};
  await insert(h.client,schema,"merchant_provider_accounts",{id:scope.accountId,project_id:project,environment,provider:scope.provider,merchant_ref:scope.merchantRef,verified_at:new Date()});
  const x:PlanReservationApproval={scope,planKey:"pro",approvalRef:"approval",approvalVersion:"v1",expiresAtMs:Date.now()+120000,predecessor:null,
    terms:{planKey:"pro",revision:1,amountMinor:9007199254740993n,currency:"USD",interval:"month",productRevision:"v1",features:["reports","export"]}};
  if(successor){
    const previous=await tx(a,t=>persistPlanRevision(t,{projectId:project,environment,accountId:scope.accountId,providerPlanId:id(),...x.terms,features:[...x.terms.features]}));
    // Bind a genuine historical subscriber to the predecessor, not an unrelated fixture plan.
    const customer=id(),subscription=id();
    await insert(h.client,schema,"customers",{id:customer,project_id:project,environment,external_id:id()});
    await insert(h.client,schema,"subscriptions",{id:subscription,project_id:project,environment,customer_id:customer,account_id:scope.accountId,
      plan_key:x.planKey,plan_revision_id:previous.id,remote_id:id(),auto_renew:true,state:"active",
      paid_from:new Date("2026-01-01T00:00:00Z"),paid_through:new Date("2027-01-01T00:00:00Z")});
    return {...x,predecessor:{revisionId:previous.id,revision:1},terms:{...x.terms,revision:2}};
  }
  return x;
}
function ctx(x:PlanReservationApproval,db=a,resolve:PlanReservationContext["authorize"]=async()=>x):PlanReservationContext{return{scope:x.scope,database:db,authorize:resolve};}
async function prepared(x:PlanReservationApproval){
  const req={planKey:x.planKey,approvalRef:x.approvalRef},r=await reservePlanRevision(ctx(x),req);
  if(r.status!=="reserved")throw Error(JSON.stringify(r));
  const p=await preparePlanRevision(ctx(x),req,r.lease);if(p.status!=="prepared")throw Error(JSON.stringify(p));
  return {x,req,lease:r.lease,p:p.preparationId};
}
type Fixture=Awaited<ReturnType<typeof prepared>>;
function bind(f:Fixture,db=a,resolve?:PlanReservationContext["authorize"],p=f.p){return bindPlanRevision(ctx(f.x,db,resolve),f.req,f.lease,p);}
function load(f:Fixture,permitted=true,db=b){return loadBoundPlanRevision({scope:f.x.scope,database:db,authorizeRecovery:async()=>permitted},f.lease.commandId);}
async function read(f:Fixture){
  const c=(await h.client.query(`SELECT * FROM ${schema}.idempotency_keys WHERE id=$1`,[f.lease.commandId])).rows[0];
  const bindings=(await h.client.query(`SELECT * FROM ${schema}.plan_bindings WHERE command_id=$1`,[f.lease.commandId])).rows;
  const audits=(await h.client.query(`SELECT action,actor_ref,resource_ref,outcome,reason_code FROM ${schema}.audit_logs WHERE command_ref=$1 AND action IN ('command.pending','plan.binding') ORDER BY action`,[f.lease.commandId])).rows;
  return {c,bindings,audits};
}
async function protectedSnapshot(){
  const names=["customers","provider_plans","subscriptions","billing_occurrences","orders","order_revisions","checkout_sessions","provider_transactions","payments","purchase_receipts",
    "entitlement_grants","credit_buckets","credit_ledger_entries","refunds","adjustment_cases","payment_events","subscription_events","trial_claims","hook_deliveries"];
  return Promise.all(names.map(async name=>(await h.client.query(`SELECT row_to_json(t)::text AS data FROM ${schema}.${name} t ORDER BY 1`)).rows));
}
async function assertBound(f:Fixture){
  const r=await read(f);
  expect(r.c).toMatchObject({state:"pending",resource_id:f.p,outcome:null});
  expect(r.bindings).toHaveLength(1);expect(r.bindings[0]).toMatchObject({command_id:f.lease.commandId,preparation_id:f.p,actor_ref:f.x.scope.operatorId,generation:f.lease.generation,lease_owner:f.lease.owner});
  expect(r.audits).toEqual([{action:"command.pending",actor_ref:f.x.scope.operatorId,resource_ref:f.p,outcome:"possible_send",reason_code:null},
    {action:"plan.binding",actor_ref:f.x.scope.operatorId,resource_ref:f.p,outcome:"bound_no_dispatch",reason_code:"local_binding_only"}]);
  return r;
}
async function hold(work:(c:Client)=>Promise<unknown>){const c=await h.connect();await c.query("BEGIN");try{await work(c);return c;}catch(e){await c.query("ROLLBACK");await h.close(c);throw e;}}
async function unblock(c:Client){await c.query("ROLLBACK");await h.close(c);}
async function waitBlocked(p:Pool){
  const pid=Number((await p.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);return pid;
}
async function observed(pid:number){const deadline=Date.now()+3000;while(Date.now()<deadline){if((await h.client.query("SELECT cardinality(pg_blocking_pids($1)) AS n",[pid])).rows[0].n>0)return;await new Promise(r=>setTimeout(r,15));}throw Error("expected actual lock wait");}

for(const successor of [false,true])test(`B01/B02 local binding ${successor?"successor":"first"} immutable financial state`,async()=>{
  const f=await prepared(await fixture(successor)),before=await protectedSnapshot();
  expect(await bind(f)).toEqual({status:"bound",preparationId:f.p,dispatch:"disabled"});await assertBound(f);
  expect((await load(f)).status).toBe("bound");expect(await protectedSnapshot()).toEqual(before);
  expect(await load(f,false)).toEqual({status:"unavailable",reason:"not_authorized"});
  expect(await loadPreparedPlanRevision({scope:f.x.scope,database:b,authorizeRecovery:async()=>true},f.lease.commandId)).toEqual({status:"recovery_required"});
});
test("B03 competing bind and repeated lookup emit one audit pair",async()=>{
  const f=await prepared(await fixture()),results=await Promise.all([bind(f,a),bind(f,b)]);
  expect(results.filter(r=>r.status==="bound")).toHaveLength(1);const before=await assertBound(f);
  expect((await load(f)).status).toBe("bound");expect(await read(f)).toEqual(before);
});
test("B04/B05 wrong preparation, changed approval digest and foreign scope fail closed",async()=>{
  const f=await prepared(await fixture()),other=await prepared(await fixture(false,"live"));
  const before=await read(f);
  expect((await bind(f,a,undefined,other.p)).status).toBe("conflict");
  expect((await bind(f,a,async()=>({...f.x,terms:{...f.x.terms,amountMinor:1n}}))).status).toBe("conflict");
  expect(await read(f)).toEqual(before);
  expect((await bind(other)).status).toBe("bound");
  expect((await loadBoundPlanRevision({scope:other.x.scope,database:b,authorizeRecovery:async()=>true},f.lease.commandId)).status).toBe("unavailable");
});
test("B07 actual command lock wait revoked authority returns generic denial",async()=>{
  const f=await prepared(await fixture()),pid=await waitBlocked(poolA),before=await read(f);
  const held=await hold(c=>c.query(`SELECT * FROM ${schema}.idempotency_keys WHERE id=$1 FOR UPDATE`,[f.lease.commandId]));
  let allowed=true;const result=bind(f,a,async()=>allowed?f.x:null);
  try{await observed(pid);allowed=false;}finally{await unblock(held);}
  expect(await result).toEqual({status:"unavailable",reason:"not_authorized"});expect(await read(f)).toEqual(before);
});
test("B08 plan lock wait denies changed predecessor authorization",async()=>{
  const f=await prepared(await fixture()),pid=await waitBlocked(poolA),before=await read(f);
  const held=await hold(c=>c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[JSON.stringify(["plan.reservation.v1",schema,project,f.x.scope.environment,f.x.scope.accountId,f.x.planKey])]));
  let allowed=true;const result=bind(f,a,async()=>allowed?f.x:null);
  try{await observed(pid);allowed=false;}finally{await unblock(held);}
  expect(await result).toEqual({status:"unavailable",reason:"not_authorized"});expect(await read(f)).toEqual(before);
});
test("B09 bound recovery rechecks authorization after actual binding table wait",async()=>{
  const f=await prepared(await fixture()),pid=await waitBlocked(poolB);expect((await bind(f)).status).toBe("bound");
  const held=await hold(c=>c.query(`LOCK TABLE ${schema}.plan_bindings IN ACCESS EXCLUSIVE MODE`));
  let allowed=true;const r=loadBoundPlanRevision({scope:f.x.scope,database:b,authorizeRecovery:async()=>allowed},f.lease.commandId);
  try{await observed(pid);allowed=false;}finally{await unblock(held);}
  expect(await r).toEqual({status:"unavailable",reason:"not_authorized"});await assertBound(f);
});
test("B10 revoke at final audit observation rolls back binding, pending and both audits",async()=>{
  const f=await prepared(await fixture()),before=await read(f);
  const result=await bind(f,a,async t=>{
    const audit=await t.db.selectFrom("audit_logs").select("id").where("command_ref","=",f.lease.commandId).where("action","=","plan.binding").executeTakeFirst();
    return audit?null:f.x;
  });
  expect(result).toEqual({status:"unavailable",reason:"not_authorized"});expect(await read(f)).toEqual(before);
});
test("B16/S21 release, recovery claim and renewal preserve original binding snapshot",async()=>{
  const f=await prepared(await fixture());expect((await bind(f)).status).toBe("bound");const before=await assertBound(f);
  await tx(a,t=>releaseCommand(t,f.lease));
  const recovered=await tx(b,t=>claimCommand(t,planReservationCommand(snapshotReservationApproval(f.x,f.x.scope,f.req)),{authorize:async(_t,scope)=>({scope,actorRef:"staff-b"}),validateReplay:async()=>"missing"}));
  expect(recovered.kind).toBe("recover");if(recovered.kind!=="recover")throw Error("expected recover");
  expect(BigInt(recovered.lease.generation)).toBe(BigInt(f.lease.generation)+1n);
  await tx(b,t=>renewCommand(t,recovered.lease));
  const after=await read(f);expect(after.bindings).toEqual(before.bindings);expect(after.audits).toEqual(before.audits);
  expect((await load(f)).status).toBe("bound");
});
test("B11/S02/S08/S11/S12/S13/S14/S17/S19 restricted direct transitions rejected independently",async()=>{
  const f=await prepared(await fixture());const initial=await read(f);
  const negative=async(set:string)=>asRole(h,roles.runtime,async c=>{
    await c.query("BEGIN");try{await expect(c.query(`UPDATE ${schema}.idempotency_keys SET ${set} WHERE id=$1`,[f.lease.commandId])).rejects.toMatchObject({code:"23514"});}finally{await c.query("ROLLBACK");}
  });
  for(const s of ["state='pending'","state='completed'","state='rejected'","outcome='applied'","cache_until=clock_timestamp()","lease_owner=NULL","generation=generation+2","attempts=attempts+1","lease_owner=gen_random_uuid()"])await negative(s);
  expect(await read(f)).toEqual(initial);expect((await bind(f)).status).toBe("bound");const pending=await assertBound(f);
  for(const s of ["state='claimed',resource_id=NULL","resource_id=NULL","resource_id=gen_random_uuid()","state='completed',outcome='applied'","state='rejected',outcome='not_applied'","next_reconcile_at=NULL","lease_owner=NULL"])await negative(s);
  await asRole(h,roles.runtime,async c=>{await expect(c.query(`INSERT INTO ${schema}.audit_logs(id,project_id,environment,action,actor_ref,command_ref,resource_ref,correlation_id,outcome) VALUES($1,$2,'test','command.pending','staff-a',$3,$4,$5,'possible_send')`,[id(),project,f.lease.commandId,f.p,id()])).rejects.toMatchObject({code:"23514"});});
  expect(await read(f)).toEqual(pending);
});
test("S22 unbound and bound review retain original resource and block claim",async()=>{
  for(const bound of [false,true]){
    const f=await prepared(await fixture());if(bound)expect((await bind(f)).status).toBe("bound");
    await asRole(h,roles.runtime,c=>c.query(`UPDATE ${schema}.idempotency_keys SET state='review',lease_owner=NULL,lease_until=NULL,next_reconcile_at=clock_timestamp(),last_error_code='OUTCOME_UNKNOWN' WHERE id=$1`,[f.lease.commandId]));
    const before=await read(f);expect(before.c.resource_id).toBe(bound?f.p:null);expect(before.bindings).toHaveLength(bound?1:0);
    expect((await load(f)).status).toBe("recovery_required");
    expect((await reservePlanRevision(ctx(f.x),f.req)).status).toBe("outcome_unknown");
    await asRole(h,roles.runtime,async c=>{await expect(c.query(`UPDATE ${schema}.idempotency_keys SET state='claimed',resource_id=NULL,next_reconcile_at=NULL WHERE id=$1`,[f.lease.commandId])).rejects.toMatchObject({code:"23514"});});
    expect((await read(f)).bindings).toEqual(before.bindings);
  }
});
test("B17/S07/M06 restricted roles cannot mutate binding or see it outside runtime",async()=>{
  const f=await prepared(await fixture());expect((await bind(f)).status).toBe("bound");
  for(const role of [roles.runtime,roles.owner])await asRole(h,role,async c=>{
    for(const q of [`UPDATE ${schema}.plan_bindings SET actor_ref='other'`,`DELETE FROM ${schema}.plan_bindings`,`TRUNCATE ${schema}.plan_bindings`])
      await expect(c.query(q)).rejects.toMatchObject({code:role===roles.runtime?"42501":"P0001"});
  });
  for(const role of [roles.reporting,roles.credentialWorker,roles.cleanup])await asRole(h,role,async c=>{await expect(c.query(`SELECT * FROM ${schema}.plan_bindings`)).rejects.toMatchObject({code:"42501"});});
  await assertBound(f);
});
test.each(["confirmed-rollback","lost-commit","release-failure"] as const)("B12 actual PostgreSQL %s",async fault=>{
  const f=await prepared(await fixture()),before=await read(f),financial=await protectedSnapshot();
  const pool=new Pool({connectionString:h.databaseUrl,max:1,options:`-c role=${roles.runtime}`}),removals=trackPoolRemovals(pool);
  const wrapped:PgPoolLike={query:()=>{throw Error("checked-out connection required");},async connect(){
    const c=await pool.connect();return {
      async query<Row>(q:PgQueryConfig){
        if(fault==="confirmed-rollback"&&q.text==="COMMIT"){expect((await c.query("ROLLBACK")).command).toBe("ROLLBACK");throw Object.assign(Error("synthetic serialization"),{code:"40001"});}
        const r=await c.query({text:q.text,values:[...(q.values??[])],...(q.types===undefined?{}:{types:q.types})});
        if(fault==="lost-commit"&&q.text==="COMMIT")throw Object.assign(Error("synthetic lost acknowledgement"),{code:"ECONNRESET"});
        return {command:r.command,rows:r.rows as Row[],rowCount:r.rowCount};
      },
      release(error){c.release(error);if(fault==="release-failure")throw Error("synthetic release failure");}
    };
  }};
  const db=database(wrapped);
  try{
    expect(await bind(f,db)).toEqual({status:fault==="confirmed-rollback"?"rolled_back":"outcome_unknown"});
    if(fault==="confirmed-rollback"){expect(await read(f)).toEqual(before);expect(await load(f)).toEqual({status:"missing"});expect((await bind(f,b)).status).toBe("bound");}
    else{await assertBound(f);expect((await load(f)).status).toBe("bound");}
    expect(await protectedSnapshot()).toEqual(financial);
  }finally{await closeSuiteResources({label:"binding-"+fault,database:db,pool,removals});}
});
test("B06 real expired short reclaimed lease cannot bind or renew, next generation can",async()=>{
  const f=await prepared(await fixture());await tx(a,t=>releaseCommand(t,f.lease));
  const short=id(),next=(BigInt(f.lease.generation)+1n).toString();
  // Legal synthetic reclaim with a bounded short lease. No trigger disable or expiry rewrite.
  await asRole(h,roles.runtime,async c=>{
    await c.query(`UPDATE ${schema}.idempotency_keys SET generation=$2,attempts=attempts+1,lease_owner=$3,lease_until=clock_timestamp()+interval '300 milliseconds',last_admitted_at=clock_timestamp() WHERE id=$1`,[f.lease.commandId,next,short]);
    await insert(c,schema,"audit_logs",{id:id(),project_id:project,environment:"test",action:"command.claim",outcome:"execute",actor_ref:f.x.scope.operatorId,command_ref:f.lease.commandId,correlation_id:id()});
  });
  const deadline=Date.now()+3000;let expired=false;
  while(Date.now()<deadline){if((await h.client.query(`SELECT lease_until<=clock_timestamp() AS expired FROM ${schema}.idempotency_keys WHERE id=$1`,[f.lease.commandId])).rows[0].expired){expired=true;break;}await new Promise(r=>setTimeout(r,15));}expect(expired).toBe(true);
  expect((await bind({...f,lease:{...f.lease,generation:next,owner:short}})).status).not.toBe("bound");
  expect((await read(f)).bindings).toHaveLength(0);
  const r=await reservePlanRevision(ctx(f.x),f.req);expect(r.status).toBe("reserved");if(r.status!=="reserved")throw Error("missing lease");
  expect(BigInt(r.lease.generation)).toBe(BigInt(next)+1n);
  expect((await bind({...f,lease:r.lease})).status).toBe("bound");
});
test("B13/B14 fact-only lookup recovers exact bigint and typed product without original request",async()=>{
  const f=await prepared(await fixture());expect((await bind(f)).status).toBe("bound");const before=await read(f);
  const pool=new Pool({connectionString:h.databaseUrl,max:1,options:`-c role=${roles.runtime}`}),removals=trackPoolRemovals(pool),db=database(pool);
  try{
    const r=await loadBoundPlanRevision({scope:f.x.scope,database:db,authorizeRecovery:async()=>true},f.lease.commandId);
    expect(r).toMatchObject({status:"bound",dispatch:"disabled",material:{preparationId:f.p,terms:{amountMinor:9007199254740993n,productRevision:"v1",features:["export","reports"]}}});
    expect(await read(f)).toEqual(before);
  }finally{await closeSuiteResources({label:"binding-restart",database:db,pool,removals});}
});
test("B15 legacy target inserted while binder waits on advisory lock denies stale predecessor",async()=>{
  const f=await prepared(await fixture()),pid=await waitBlocked(poolA);
  const held=await hold(c=>c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[JSON.stringify(["plan.reservation.v1",schema,project,"test",f.x.scope.accountId,f.x.planKey])]));
  const r=bind(f);
  try{await observed(pid);await tx(b,t=>persistPlanRevision(t,{projectId:project,environment:"test",accountId:f.x.scope.accountId,providerPlanId:id(),...f.x.terms,features:[...f.x.terms.features]}));}
  finally{await unblock(held);}
  expect(await r).toEqual({status:"unavailable",reason:"stale_predecessor"});expect((await read(f)).bindings).toHaveLength(0);
});
async function rawBinding(f:Fixture){
  const c=(await read(f)).c;
  return {command_id:f.lease.commandId,preparation_id:f.p,project_id:project,environment:"test",account_id:f.x.scope.accountId,
    installation_id:f.x.scope.installationId,provider:f.x.scope.provider,plan_key:f.x.planKey,revision:f.x.terms.revision,format_version:1,hash_version:1,request_hash:c.request_hash,
    actor_ref:f.x.scope.operatorId,generation:f.lease.generation,lease_owner:f.lease.owner,approval_digest:"c".repeat(64),
    verified_at:(await h.client.query(`SELECT verified_at::text AS v FROM ${schema}.merchant_provider_accounts WHERE id=$1`,[f.x.scope.accountId])).rows[0].v};
}
test("S03/S05/S06/S15 deferred orphan binding, malformed snapshots and missing audit fail actual COMMIT",async()=>{
  const f=await prepared(await fixture()),raw=await rawBinding(f),before=await read(f);
  for(const variant of [{generation:"99"},{lease_owner:id()},{actor_ref:"other"},{preparation_id:id()},{installation_id:"other"},{provider:"paystack"},{plan_key:"other"},{revision:9},{format_version:2},{hash_version:2},{request_hash:"d".repeat(64)},{environment:"live"},{account_id:id()},{project_id:id()}]){
    await asRole(h,roles.runtime,async c=>{await c.query("BEGIN");try{await expect(insert(c,schema,"plan_bindings",{...raw,...variant})).rejects.toBeDefined();}finally{await c.query("ROLLBACK");}});
    expect(await read(f)).toEqual(before);
  }
  for(const finish of ["COMMIT","SET CONSTRAINTS ALL IMMEDIATE"]){
    await asRole(h,roles.runtime,async c=>{await c.query("BEGIN");try{await insert(c,schema,"plan_bindings",raw);await expect(c.query(finish)).rejects.toMatchObject({code:"23514"});}finally{await c.query("ROLLBACK");}});
    expect(await read(f)).toEqual(before);
  }
  await asRole(h,roles.runtime,async c=>{await c.query("BEGIN");try{
    await insert(c,schema,"plan_bindings",raw);
    await c.query(`UPDATE ${schema}.idempotency_keys SET state='pending',resource_id=$2,next_reconcile_at=clock_timestamp() WHERE id=$1`,[f.lease.commandId,f.p]);
    await expect(c.query("COMMIT")).rejects.toMatchObject({code:"23514"});
  }finally{await c.query("ROLLBACK");}});
  expect(await read(f)).toEqual(before);expect((await bind(f)).status).toBe("bound");
});
test("S01 plan command INSERT variants rejected, unrelated arbitrary audit refs preserved (S23/B18)",async()=>{
  const f=await prepared(await fixture());
  const c=(await read(f)).c;
  const base={id:id(),project_id:project,environment:"test",owner_scope:f.x.scope.accountId,operation_kind:"plan.reserve.v1",business_key:"plan-v1:"+"e".repeat(64),hash_version:1,request_hash:c.request_hash,state:"claimed"};
  for(const variant of [{state:"pending"},{state:"review"},{state:"completed"},{state:"rejected"},{resource_id:id()},{outcome:"applied"},{generation:"1"},{attempts:1},{lease_owner:id()},{lease_until:new Date()},{last_admitted_at:new Date()},{next_reconcile_at:new Date()},{last_error_code:"OUTCOME_UNKNOWN"},{cache_until:new Date()}]){
    await asRole(h,roles.runtime,async q=>{await q.query("BEGIN");try{await expect(insert(q,schema,"idempotency_keys",{...base,...variant})).rejects.toMatchObject({code:"23514"});}finally{await q.query("ROLLBACK");}});
  }
  await asRole(h,roles.runtime,q=>insert(q,schema,"audit_logs",{id:id(),project_id:project,environment:"test",action:"command.pending",actor_ref:"generic",command_ref:"arbitrary:not-a-uuid",resource_ref:"opaque",correlation_id:id(),outcome:"possible_send"}));
  await asRole(h,roles.runtime,async q=>{await expect(insert(q,schema,"audit_logs",{id:id(),project_id:project,environment:"test",action:"plan.binding",actor_ref:"generic",command_ref:"arbitrary:not-a-uuid",resource_ref:"opaque",correlation_id:id(),outcome:"bound_no_dispatch"})).rejects.toMatchObject({code:"23514"});});
});
test("S04/S09/S10/S16/S17 review cannot acquire binding or resume; direct early binding with invalid lease denied",async()=>{
  const f=await prepared(await fixture()),raw=await rawBinding(f);await tx(a,t=>releaseCommand(t,f.lease));
  await asRole(h,roles.runtime,async c=>{await expect(insert(c,schema,"plan_bindings",raw)).rejects.toMatchObject({code:"23514"});});
  await asRole(h,roles.runtime,c=>c.query(`UPDATE ${schema}.idempotency_keys SET state='review',next_reconcile_at=clock_timestamp(),last_error_code='OUTCOME_UNKNOWN' WHERE id=$1`,[f.lease.commandId]));
  await asRole(h,roles.runtime,async c=>{
    await expect(insert(c,schema,"plan_bindings",raw)).rejects.toMatchObject({code:"23514"});
    for(const set of ["state='pending',resource_id=gen_random_uuid()","state='claimed',next_reconcile_at=NULL","generation=generation+1,attempts=attempts+1","lease_owner=gen_random_uuid(),lease_until=clock_timestamp()+interval '1 minute'","outcome='not_applied'"])
      await expect(c.query(`UPDATE ${schema}.idempotency_keys SET ${set} WHERE id=$1`,[f.lease.commandId])).rejects.toMatchObject({code:"23514"});
  });
});
test("B10 actual audit insert wait rolls back when authority revoked",async()=>{
  const f=await prepared(await fixture()),before=await read(f),pid=await waitBlocked(poolA);
  const holder=await hold(c=>c.query(`LOCK TABLE ${schema}.audit_logs IN SHARE MODE`));
  let allowed=true;const pending=bind(f,a,async()=>allowed?f.x:null);
  try{await observed(pid);allowed=false;}finally{await unblock(holder);}
  expect(await pending).toEqual({status:"unavailable",reason:"not_authorized"});expect(await read(f)).toEqual(before);
});
test("S19 competing audit insert serialized against command and cannot duplicate winning audit",async()=>{
  const f=await prepared(await fixture()),pid=await waitBlocked(poolB);
  let signal!:()=>void,resume!:()=>void;const atAudit=new Promise<void>(r=>{signal=r;}),go=new Promise<void>(r=>{resume=r;});
  let paused=false;
  const pending=bind(f,a,async t=>{
    if(!paused && await t.db.selectFrom("audit_logs").select("id").where("command_ref","=",f.lease.commandId).where("action","=","plan.binding").executeTakeFirst()){
      paused=true;signal();await go;
    }
    return f.x;
  });
  const reached=await Promise.race([atAudit.then(()=>true),pending.then(()=>false)]);expect(reached).toBe(true);
  const contender=poolB.query(`INSERT INTO ${schema}.audit_logs(id,project_id,environment,action,actor_ref,command_ref,resource_ref,correlation_id,outcome,reason_code) VALUES($1,$2,'test','plan.binding','staff-a',$3,$4,$5,'bound_no_dispatch','local_binding_only')`,[id(),project,f.lease.commandId,f.p,id()]);
  const rejected=expect(contender).rejects.toMatchObject({code:"23514"});
  try{await observed(pid);}finally{resume();}
  expect((await pending).status).toBe("bound");await rejected;await assertBound(f);
});
test("S05/S20 actual final-state audit correspondence variant controls and valid direct transaction",async()=>{
  const f=await prepared(await fixture()),raw=await rawBinding(f),before=await read(f);
  const base={project_id:project,environment:"test",actor_ref:"staff-a",command_ref:f.lease.commandId,resource_ref:f.p,correlation_id:id()};
  const generic={...base,action:"command.pending",outcome:"possible_send",reason_code:null};
  const binding={...base,action:"plan.binding",outcome:"bound_no_dispatch",reason_code:"local_binding_only"};
  const variants=[
    [generic],[binding],[generic,{...binding,actor_ref:"other"}],[generic,{...binding,resource_ref:id()}],
    [generic,{...binding,reason_code:null}],[generic,{...binding,outcome:"possible_send"}],
    [{...generic,actor_ref:"other"},binding],[{...generic,outcome:"wrong"},binding],
    [generic,binding,binding],[generic,generic,binding]
  ];
  for(const audits of variants){
    await asRole(h,roles.runtime,async c=>{
      await c.query("BEGIN");
      try{
        await insert(c,schema,"plan_bindings",raw);
        await c.query(`UPDATE ${schema}.idempotency_keys SET state='pending',resource_id=$2,next_reconcile_at=clock_timestamp() WHERE id=$1`,[f.lease.commandId,f.p]);
        await expect((async()=>{for(const audit of audits)await insert(c,schema,"audit_logs",{...audit,id:id()});await c.query("COMMIT");})()).rejects.toMatchObject({code:"23514"});
      }finally{await c.query("ROLLBACK");}
    });
    expect(await read(f)).toEqual(before);
  }
  await asRole(h,roles.runtime,async c=>{
    await c.query("BEGIN");try{
      await insert(c,schema,"plan_bindings",raw);
      await c.query(`UPDATE ${schema}.idempotency_keys SET state='pending',resource_id=$2,next_reconcile_at=clock_timestamp() WHERE id=$1`,[f.lease.commandId,f.p]);
      for(const audit of [generic,binding])await insert(c,schema,"audit_logs",{...audit,id:id()});
      await c.query("SET CONSTRAINTS ALL IMMEDIATE");await c.query("COMMIT");
    }finally{await c.query("ROLLBACK");}
  });await assertBound(f);
});
test.each(["approval-version","changed-actor","account-disabled","account-reverified"] as const)("B07 post-wait %s is denied with no binding/audit",async variant=>{
  const f=await prepared(await fixture()),before=await read(f),pid=await waitBlocked(poolA);
  const held=await hold(c=>c.query(`SELECT * FROM ${schema}.idempotency_keys WHERE id=$1 FOR UPDATE`,[f.lease.commandId]));
  let approved=f.x;
  const pending=bind(f,a,async()=>approved);
  try{
    await observed(pid);
    if(variant==="approval-version")approved={...approved,approvalVersion:"v2"};
    if(variant==="changed-actor")approved={...approved,scope:{...approved.scope,operatorId:"staff-b"}};
    if(variant==="account-disabled"||variant==="account-reverified")await asRole(h,roles.credentialWorker,c=>c.query(`UPDATE ${schema}.merchant_provider_accounts SET ${variant==="account-disabled"?"disabled_at=clock_timestamp()":"verified_at=verified_at-interval '1 microsecond'"} WHERE id=$1`,[f.x.scope.accountId]));
  }finally{await unblock(held);}
  expect(await pending).toEqual({status:"unavailable",reason:"not_authorized"});expect(await read(f)).toEqual(before);
});
test("S02/S18 scoped direct pending and immutable identity changes reject; no unrelated privilege grants",async()=>{
  const f=await prepared(await fixture()),before=await read(f);
  await asRole(h,roles.runtime,async c=>{
    for(const set of [`state='pending',resource_id='${f.p}',next_reconcile_at=clock_timestamp()`, "state='review',resource_id=gen_random_uuid(),lease_owner=NULL,lease_until=NULL,next_reconcile_at=clock_timestamp(),last_error_code='OUTCOME_UNKNOWN'"])
      await expect(c.query(`UPDATE ${schema}.idempotency_keys SET ${set} WHERE id=$1`,[f.lease.commandId])).rejects.toMatchObject({code:"23514"});
    for(const set of ["business_key='other'","operation_kind='other'","request_hash='other'","owner_scope='other'"])
      await expect(c.query(`UPDATE ${schema}.idempotency_keys SET ${set} WHERE id=$1`,[f.lease.commandId])).rejects.toMatchObject({code:"42501"});
    await expect(c.query(`DELETE FROM ${schema}.idempotency_keys WHERE id=$1`,[f.lease.commandId])).rejects.toMatchObject({code:"42501"});
  });
  expect(await read(f)).toEqual(before);
});
test("B18/S23 generic local and recovered commands still complete against installed 007",async()=>{
  const scope={projectId:project,environment:"test" as const,ownerScope:id(),operationKind:"generic.test"};
  const checks={authorize:async()=>({scope,actorRef:"generic"}),validateReplay:async()=>"available" as const};
  for(const recovered of [false,true]){
    const request={...scope,keys:{explicit:id()},intent:{terms:{amount:"1"}}};
    const claim=await tx(a,t=>claimCommand(t,request,checks));expect(claim.kind).toBe("execute");if(claim.kind!=="execute")throw Error("expected lease");
    const resource=id();
    if(recovered){
      expect(await tx(a,t=>preparePossibleSend(t,claim.lease,async()=>resource))).toBe(resource);
      await tx(a,t=>releaseCommand(t,claim.lease));
      const r=await tx(b,t=>claimCommand(t,request,checks));if(r.kind!=="recover")throw Error("expected recovery");
      expect(await tx(b,t=>completeRecoveredCommand(t,r.lease,async()=>"applied"))).toEqual({resourceId:resource,outcome:"applied"});
    }else expect(await tx(a,t=>completeLocalCommand(t,claim.lease,async()=>resource))).toEqual({resourceId:resource,outcome:"applied"});
    expect(await tx(a,t=>claimCommand(t,request,checks))).toMatchObject({kind:"replay",result:{resourceId:resource,outcome:"applied"}});
  }
});
test("B07 actual approved deadline passes while command blocked",async()=>{
  const f=await prepared(await fixture()),before=await read(f),pid=await waitBlocked(poolA);
  const held=await hold(c=>c.query(`SELECT * FROM ${schema}.idempotency_keys WHERE id=$1 FOR UPDATE`,[f.lease.commandId]));
  const expiry=Date.now()+800;const pending=bind(f,a,async()=>({...f.x,expiresAtMs:expiry}));
  try{
    await observed(pid);let expired=false;
    while(Date.now()<expiry+1000){const r=await h.client.query("SELECT clock_timestamp()>=to_timestamp($1::double precision/1000) AS expired",[expiry]);if(r.rows[0].expired){expired=true;break;}await new Promise(r=>setTimeout(r,15));}
    expect(expired).toBe(true);
  }finally{await unblock(held);}
  expect(await pending).toEqual({status:"unavailable",reason:"not_authorized"});expect(await read(f)).toEqual(before);
});
test("B09 missing-binding negative after wait does not disclose absence to revoked caller",async()=>{
  const f=await prepared(await fixture()),pid=await waitBlocked(poolB),before=await read(f);
  expect(await load(f)).toEqual({status:"missing"});
  const held=await hold(c=>c.query(`LOCK TABLE ${schema}.plan_bindings IN ACCESS EXCLUSIVE MODE`));
  let allowed=true;const pending=loadBoundPlanRevision({scope:f.x.scope,database:b,authorizeRecovery:async()=>allowed},f.lease.commandId);
  try{await observed(pid);allowed=false;}finally{await unblock(held);}
  expect(await pending).toEqual({status:"unavailable",reason:"not_authorized"});expect(await read(f)).toEqual(before);
});
test("B14 malformed preparation digest and features never bind; exact version type not substituted",async()=>{
  const x=await fixture(),req={planKey:x.planKey,approvalRef:x.approvalRef};
  const r=await reservePlanRevision(ctx(x),req);if(r.status!=="reserved")throw Error("missing lease");
  const c=(await h.client.query(`SELECT request_hash FROM ${schema}.idempotency_keys WHERE id=$1`,[r.lease.commandId])).rows[0];
  const p=id(),f={x,req,lease:r.lease,p};
  await asRole(h,roles.runtime,q=>insert(q,schema,"plan_preparations",{id:p,command_id:r.lease.commandId,project_id:project,environment:"test",account_id:x.scope.accountId,installation_id:x.scope.installationId,
    provider:x.scope.provider,plan_key:x.planKey,revision:1,predecessor_id:null,predecessor_revision:null,amount_minor:x.terms.amountMinor.toString(),currency:"USD",billing_interval:"month",
    product_revision:"1",features:'["export","export"]',format_version:1,hash_version:1,request_hash:c.request_hash}));
  const before=await read(f);expect((await bind(f)).status).not.toBe("bound");expect(await read(f)).toEqual(before);
});
test("B15 post-binding legacy target is retained and recovery reports stale predecessor without replacing binding",async()=>{
  const f=await prepared(await fixture());expect((await bind(f)).status).toBe("bound");const before=await assertBound(f);
  await tx(b,t=>persistPlanRevision(t,{projectId:project,environment:"test",accountId:f.x.scope.accountId,providerPlanId:id(),...f.x.terms,features:[...f.x.terms.features]}));
  expect(await load(f)).toEqual({status:"unavailable",reason:"stale_predecessor"});expect(await read(f)).toEqual(before);
});
test("B17 hostile request, lease and context shapes fail closed without invoking accessors",async()=>{
  const f=await prepared(await fixture()),before=await read(f);let getter=0;
  const poisoned={get planKey(){getter++;return f.req.planKey;},approvalRef:f.req.approvalRef};
  expect(await bindPlanRevision(ctx(f.x),poisoned,f.lease,f.p)).toEqual({status:"unavailable",reason:"invalid_request"});
  expect(await bindPlanRevision(ctx(f.x),f.req,new Proxy(f.lease,{}),f.p)).toEqual({status:"unavailable",reason:"invalid_request"});
  expect(await loadBoundPlanRevision(new Proxy({scope:f.x.scope,database:b,authorizeRecovery:async()=>true},{}),f.lease.commandId)).toEqual({status:"unavailable",reason:"invalid_request"});
  expect(getter).toBe(0);expect(await read(f)).toEqual(before);
});
test("S12–S17 independent illegal shape and lease variants, same transaction valid bind and release",async()=>{
  const f=await prepared(await fixture()),before=await read(f),raw=await rawBinding(f);
  await asRole(h,roles.runtime,async c=>{
    for(const set of ["safe_response='{}'::jsonb","last_admitted_at=NULL","lease_until='infinity'","last_admitted_at='infinity'","generation=0,attempts=0","generation=generation-1,attempts=attempts-1",
      "generation=generation+1,attempts=attempts+1,lease_owner=gen_random_uuid(),lease_until=clock_timestamp()+interval '1 minute'",
      "state='review',next_reconcile_at=clock_timestamp(),last_error_code='OUTCOME_UNKNOWN'",
      "state='review',lease_owner=NULL,lease_until=NULL,next_reconcile_at=clock_timestamp(),last_error_code='wrong'",
      "state='review',lease_owner=NULL,lease_until=NULL,next_reconcile_at=clock_timestamp(),last_error_code='OUTCOME_UNKNOWN',attempts=attempts+1"])
      await expect(c.query(`UPDATE ${schema}.idempotency_keys SET ${set} WHERE id=$1`,[f.lease.commandId])).rejects.toMatchObject({code:"23514"});
  });
  expect(await read(f)).toEqual(before);
  // Valid current binding transition followed by release in the same transaction: deferred
  // checker must use final resource/audits rather than queued NEW's mutable lease snapshot.
  await asRole(h,roles.runtime,async c=>{
    await c.query("BEGIN");
    try{
      await insert(c,schema,"plan_bindings",raw);
      await c.query(`UPDATE ${schema}.idempotency_keys SET state='pending',resource_id=$2,next_reconcile_at=clock_timestamp() WHERE id=$1`,[f.lease.commandId,f.p]);
      for(const action of ["command.pending","plan.binding"])await insert(c,schema,"audit_logs",{id:id(),project_id:project,environment:"test",action,actor_ref:"staff-a",command_ref:f.lease.commandId,resource_ref:f.p,correlation_id:id(),outcome:action==="plan.binding"?"bound_no_dispatch":"possible_send",reason_code:action==="plan.binding"?"local_binding_only":null});
      await c.query(`UPDATE ${schema}.idempotency_keys SET lease_owner=NULL,lease_until=NULL,next_reconcile_at=clock_timestamp() WHERE id=$1`,[f.lease.commandId]);
      await c.query("COMMIT");
    }finally{await c.query("ROLLBACK");}
  });
  const committed=await assertBound(f);expect(committed.c.lease_owner).toBeNull();expect((await load(f)).status).toBe("bound");
});

// Promoted independently reviewed supplemental probes; reuse the same isolated fixture.
test("S04/S06 duplicate B from pending and bound review denied independently",async()=>{
  const f=await prepared(await fixture()),raw=await rawBinding(f);expect((await bind(f)).status).toBe("bound");
  await asRole(h,roles.runtime,async c=>{await expect(insert(c,schema,"plan_bindings",raw)).rejects.toMatchObject({code:"23514"});});
  const before=await assertBound(f);
  await asRole(h,roles.runtime,c=>c.query(`UPDATE ${schema}.idempotency_keys SET state='review',lease_owner=NULL,lease_until=NULL,next_reconcile_at=clock_timestamp(),last_error_code='OUTCOME_UNKNOWN' WHERE id=$1`,[f.lease.commandId]));
  await asRole(h,roles.runtime,async c=>{await expect(insert(c,schema,"plan_bindings",raw)).rejects.toMatchObject({code:"23514"});});
  expect((await read(f)).bindings).toEqual(before.bindings);
});
test("S09–S11 every review cross-class or terminal outcome denied",async()=>{
  for(const bound of [false,true]){
    const f=await prepared(await fixture());if(bound)expect((await bind(f)).status).toBe("bound");
    await asRole(h,roles.runtime,c=>c.query(`UPDATE ${schema}.idempotency_keys SET state='review',lease_owner=NULL,lease_until=NULL,next_reconcile_at=clock_timestamp(),last_error_code='OUTCOME_UNKNOWN' WHERE id=$1`,[f.lease.commandId]));
    const before=await read(f);
    await asRole(h,roles.runtime,async c=>{
      for(const set of ["state='claimed',resource_id=NULL,next_reconcile_at=NULL",`state='pending',resource_id='${f.p}'`,bound?"resource_id=NULL":`resource_id='${f.p}'`,"state='completed',outcome='applied'","state='rejected',outcome='not_applied'"])
        await expect(c.query(`UPDATE ${schema}.idempotency_keys SET ${set} WHERE id=$1`,[f.lease.commandId])).rejects.toMatchObject({code:"23514"});
    });expect(await read(f)).toEqual(before);
  }
});
test("S14 direct SQL expired pending renewal and release denied; lawful recover still allowed",async()=>{
  const f=await prepared(await fixture());expect((await bind(f)).status).toBe("bound");await tx(a,t=>releaseCommand(t,f.lease));
  const lease=id();
  await asRole(h,roles.runtime,c=>c.query(`UPDATE ${schema}.idempotency_keys SET generation=generation+1,attempts=attempts+1,lease_owner=$2,lease_until=clock_timestamp()+interval '300 milliseconds',last_admitted_at=clock_timestamp() WHERE id=$1`,[f.lease.commandId,lease]));
  const deadline=Date.now()+3000;let expired=false;
  while(Date.now()<deadline){if((await h.client.query(`SELECT lease_until<=clock_timestamp() AS expired FROM ${schema}.idempotency_keys WHERE id=$1`,[f.lease.commandId])).rows[0].expired){expired=true;break;}await new Promise(r=>setTimeout(r,15));}expect(expired).toBe(true);
  const before=await read(f);
  await asRole(h,roles.runtime,async c=>{
    for(const set of ["lease_until=clock_timestamp()+interval '1 minute'","lease_owner=NULL,lease_until=NULL,next_reconcile_at=clock_timestamp()"])
      await expect(c.query(`UPDATE ${schema}.idempotency_keys SET ${set} WHERE id=$1`,[f.lease.commandId])).rejects.toMatchObject({code:"23514"});
  });
  expect(await read(f)).toEqual(before);
  const r=await tx(b,t=>claimCommand(t,planReservationCommand(snapshotReservationApproval(f.x,f.x.scope,f.req)),{authorize:async(_t,scope)=>({scope,actorRef:"staff-b"}),validateReplay:async()=>"missing"}));
  expect(r.kind).toBe("recover");expect((await read(f)).bindings).toEqual(before.bindings);
});
test("S15 U→P with binding and changed generation/attempt or owner rejected",async()=>{
  const f=await prepared(await fixture()),raw=await rawBinding(f),before=await read(f);
  for(const variant of ["generation=generation+1,attempts=attempts+1","lease_owner=gen_random_uuid()","attempts=attempts+1"]){
    await asRole(h,roles.runtime,async c=>{await c.query("BEGIN");try{
      await insert(c,schema,"plan_bindings",raw);
      await expect(c.query(`UPDATE ${schema}.idempotency_keys SET state='pending',resource_id=$2,next_reconcile_at=clock_timestamp(),${variant} WHERE id=$1`,[f.lease.commandId,f.p])).rejects.toMatchObject({code:"23514"});
    }finally{await c.query("ROLLBACK");}});
    expect(await read(f)).toEqual(before);
  }
});
test("S18 owner protected identity edits and deletion fail",async()=>{
  const f=await prepared(await fixture());
  await asRole(h,roles.owner,async c=>{
    await expect(c.query(`UPDATE ${schema}.idempotency_keys SET business_key='plan-v1:'||repeat('e',64) WHERE id=$1`,[f.lease.commandId])).rejects.toMatchObject({code:"23514"});
    await expect(c.query(`DELETE FROM ${schema}.idempotency_keys WHERE id=$1`,[f.lease.commandId])).rejects.toMatchObject({code:"23514"});
  });
});
test("S22 legal unbound review without preparation blocks work after restart",async()=>{
  const x=await fixture(),req={planKey:x.planKey,approvalRef:x.approvalRef},r=await reservePlanRevision(ctx(x),req);
  if(r.status!=="reserved")throw Error("expected reservation");
  await asRole(h,roles.runtime,c=>c.query(`UPDATE ${schema}.idempotency_keys SET state='review',lease_owner=NULL,lease_until=NULL,next_reconcile_at=clock_timestamp(),last_error_code='OUTCOME_UNKNOWN' WHERE id=$1`,[r.lease.commandId]));
  expect(await loadBoundPlanRevision({scope:x.scope,database:b,authorizeRecovery:async()=>true},r.lease.commandId)).toEqual({status:"recovery_required"});
  expect((await reservePlanRevision(ctx(x,b),req)).status).toBe("outcome_unknown");
  expect((await h.client.query(`SELECT * FROM ${schema}.plan_preparations WHERE command_id=$1`,[r.lease.commandId])).rows).toHaveLength(0);
});
test("B05 concurrent natural target reservation stays one command/preparation/binding",async()=>{
  const x=await fixture(),req={planKey:x.planKey,approvalRef:x.approvalRef};
  const results=await Promise.all([reservePlanRevision(ctx(x,a),req),reservePlanRevision(ctx(x,b),req)]);
  const winners=results.filter(r=>r.status==="reserved");expect(winners).toHaveLength(1);const r=winners[0];if(r?.status!=="reserved")throw Error("expected reserved");
  const p=await preparePlanRevision(ctx(x),req,r.lease);if(p.status!=="prepared")throw Error("expected prep");
  const f={x,req,lease:r.lease,p:p.preparationId};expect((await bind(f)).status).toBe("bound");await assertBound(f);
  for(const t of ["idempotency_keys","plan_preparations","plan_bindings"]){
    const col=t==="idempotency_keys"?"owner_scope":"account_id";expect((await h.client.query(`SELECT count(*)::int AS n FROM ${schema}.${t} WHERE ${col}=$1`,[x.scope.accountId])).rows[0].n).toBe(1);
  }
});
test("B09 missing preparation negative during actual relation wait revokes uniformly",async()=>{
  const x=await fixture(),req={planKey:x.planKey,approvalRef:x.approvalRef};const r=await reservePlanRevision(ctx(x),req);if(r.status!=="reserved")throw Error("expected reserved");
  const f={x,req,lease:r.lease,p:id()},before=await read(f),pid=await waitBlocked(poolA);
  const held=await hold(c=>c.query(`LOCK TABLE ${schema}.plan_preparations IN ACCESS EXCLUSIVE MODE`));let allowed=true;
  const pending=bind(f,a,async()=>allowed?x:null);
  try{await observed(pid);allowed=false;}finally{await unblock(held);}
  expect(await pending).toEqual({status:"unavailable",reason:"not_authorized"});expect(await read(f)).toEqual(before);
});
test("B10 actual binding INSERT table wait revocation rolls back",async()=>{
  const f=await prepared(await fixture()),before=await read(f),pid=await waitBlocked(poolA);
  const held=await hold(c=>c.query(`LOCK TABLE ${schema}.plan_bindings IN SHARE MODE`));let allowed=true;
  const pending=bind(f,a,async()=>allowed?f.x:null);
  try{await observed(pid);allowed=false;}finally{await unblock(held);}
  expect(await pending).toEqual({status:"unavailable",reason:"not_authorized"});expect(await read(f)).toEqual(before);
});


test("B10 actual composite preparation FK lock wait denies changed account before binding commits",async()=>{
 const f=await prepared(await fixture()),before=await read(f),pid=await waitBlocked(poolA);
 // SELECT FOR UPDATE holds the existing immutable preparation key; B insertion's
 // scoped FK KEY SHARE must wait, while the ordinary preparation read remains legal.
 const holder=await hold(c=>c.query(`SELECT id FROM ${schema}.plan_preparations WHERE id=$1 FOR UPDATE`,[f.p]));
 const pending=bind(f);
 try{
  await observed(pid);
  await asRole(h,roles.credentialWorker,c=>c.query(`UPDATE ${schema}.merchant_provider_accounts SET verified_at=verified_at-interval '1 microsecond' WHERE id=$1`,[f.x.scope.accountId]));
 }finally{await unblock(holder);}
 expect(await pending).toEqual({status:"unavailable",reason:"not_authorized"});expect(await read(f)).toEqual(before);
});
test("S19 absent canonical UUID audit race fences concurrent initial plan insertion; preexisting unrelated audit preserved",async()=>{
 const f=await prepared(await fixture()),command=id();
 const row={id:command,project_id:project,environment:"test",owner_scope:f.x.scope.accountId,operation_kind:"plan.reserve.v1",business_key:"plan-v1:"+"d".repeat(64),hash_version:1,request_hash:"e".repeat(64),state:"claimed"};
 const holder=await hold(async c=>{await c.query(`SET LOCAL ROLE "${roles.runtime}"`);await insert(c,schema,"idempotency_keys",row);});
 const pid=await waitBlocked(poolB),q=poolB.query(`INSERT INTO ${schema}.audit_logs(id,project_id,environment,action,actor_ref,command_ref,resource_ref,correlation_id,outcome) VALUES($1,$2,'live','command.pending','staff-a',$3,$4,$5,'possible_send')`,[id(),project,command,id(),id()]);
 const rejected=expect(q).rejects.toMatchObject({code:"23514"});
 try{await observed(pid);await holder.query("COMMIT");}finally{await unblock(holder);}
 await rejected;
 expect((await h.client.query(`SELECT state,resource_id FROM ${schema}.idempotency_keys WHERE id=$1`,[command])).rows).toEqual([{state:"claimed",resource_id:null}]);
 expect((await h.client.query(`SELECT * FROM ${schema}.audit_logs WHERE command_ref=$1 AND action='command.pending'`,[command])).rows).toHaveLength(0);
 const earlier=id(),auditId=id();
 await asRole(h,roles.runtime,c=>insert(c,schema,"audit_logs",{id:auditId,project_id:project,environment:"live",action:"command.pending",actor_ref:"generic",command_ref:earlier,resource_ref:id(),correlation_id:id(),outcome:"possible_send"}));
 await asRole(h,roles.runtime,async c=>{await expect(insert(c,schema,"idempotency_keys",{...row,id:earlier,business_key:"plan-v1:"+"f".repeat(64)})).rejects.toMatchObject({code:"23514"});});
 expect((await h.client.query(`SELECT id FROM ${schema}.audit_logs WHERE id=$1`,[auditId])).rows).toEqual([{id:auditId}]);
 expect((await h.client.query(`SELECT id FROM ${schema}.idempotency_keys WHERE id=$1`,[earlier])).rows).toHaveLength(0);
});


test("installed operation composes only confirmed local reservation, preparation and binding with authorized recovery",async()=>{
  const {prepareInstalledPlanBinding,recoverInstalledPlanBinding}=await import("../../src/interfaces/operations");
  const x=await fixture(true),req={planKey:x.planKey,approvalRef:x.approvalRef};
  const before=await protectedSnapshot();
  const installed={resolvePreparation:vi.fn(async()=>ctx(x)),resolveRecovery:vi.fn(async()=>({
    scope:x.scope,database:b,authorizeRecovery:async()=>true
  }))};
  expect(await prepareInstalledPlanBinding(req)).toEqual({status:"unavailable",reason:"installed_authority_unavailable"});
  expect(await prepareInstalledPlanBinding({...req,amountMinor:1n},installed)).toEqual({status:"unavailable",reason:"invalid_request"});
  expect(installed.resolvePreparation).not.toHaveBeenCalled();
  const result=await prepareInstalledPlanBinding(req,installed);
  expect(result.status).toBe("local_binding_pending");
  if(result.status!=="local_binding_pending")throw Error("binding failed");
  expect(result.dispatch).toBe("disabled");
  const command=result.commandId;
  const rows=async()=> (await h.client.query(`SELECT command_id,preparation_id FROM ${schema}.plan_bindings WHERE command_id=$1`,[command])).rows;
  const exact=await rows();expect(exact).toHaveLength(1);
  expect(await recoverInstalledPlanBinding(command,{...installed,resolveRecovery:async()=>null})).toEqual({status:"denied"});
  expect(await recoverInstalledPlanBinding(command,installed)).toEqual(result);
  const retry=await prepareInstalledPlanBinding(req,installed);
  expect(["busy","recovery_required","outcome_unknown"]).toContain(retry.status);
  expect(await rows()).toEqual(exact);
  expect(await protectedSnapshot()).toEqual(before);
});
