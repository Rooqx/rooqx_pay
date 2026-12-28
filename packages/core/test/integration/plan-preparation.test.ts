import { Pool, type Client } from "pg";
import { afterAll, beforeAll, expect, test } from "vitest";
import { persistPlanRevision } from "../../src/domain/subscriptions/plans";
import { parseConfig } from "../../src/foundation/config";
import { createDatabaseClientFromConfig, type DatabaseClient, type PgPoolLike, type PgQueryConfig } from "../../src/infra/database/client";
import type { DatabaseSchema } from "../../src/infra/database/schema";
import { runTransaction, type DatabaseTransaction } from "../../src/infra/database/transaction";
import { generateUuidV7 as id } from "../../src/infra/database/uuid";
import { releaseCommand, type CommandLease } from "../../src/orchestration/idempotency/commands";
import { reservePlanRevision, type PlanReservationContext, type PlanReservationResult } from "../../src/orchestration/plans/reservation";
import { type PlanReservationApproval,
  type PlanReservationScope } from "../../src/orchestration/plans/reservation-intent";
import { asRole, financialGraph, insert, insertGraph, installPreparationSchema, provision, roles } from "./owner-integration-fixtures";
import { closeSuiteResources, trackPoolRemovals, type PoolRemovals } from "./pool-cleanup";
import { startPostgres, type PostgresHarness } from "./postgres";
import { preparePlanRevision, loadPreparedPlanRevision, type PlanPreparationRecoveryContext } from "../../src/orchestration/plans/preparation";

type Db = DatabaseClient<DatabaseSchema>;
type Tx = DatabaseTransaction<DatabaseSchema>;
const schema = "plan_preparation_test";
let h: PostgresHarness, project: string;
let poolA: Pool, poolB: Pool, a: Db, b: Db, trackA: PoolRemovals, trackB: PoolRemovals;

function pool(name: string) { return new Pool({connectionString:h.databaseUrl,max:1,
  options:`-c role=${roles.runtime}`,application_name:name}); }
function database(p: Pool | PgPoolLike, schemaName=schema) {
  return createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",database:p,schema:schemaName}));
}
beforeAll(async () => {
  h = await startPostgres();
  await provision(h); await installPreparationSchema(h,schema);
  project = (await h.client.query<{id:string}>(`SELECT id FROM ${schema}.projects`)).rows[0]!.id;
  poolA=pool("preparation-a"); poolB=pool("preparation-b");
  trackA=trackPoolRemovals(poolA); trackB=trackPoolRemovals(poolB);
  a=database(poolA); b=database(poolB);
  for (const p of [poolA,poolB]) expect((await p.query("SELECT current_user AS role")).rows[0].role).toBe(roles.runtime);
  expect((await poolA.query("SELECT pg_backend_pid() AS pid")).rows[0].pid)
    .not.toBe((await poolB.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
  // Existing nonempty financial graph must survive every reservation unchanged.
  await insertGraph(h.client,schema,financialGraph(project));
});
afterAll(async () => {
  const errors: unknown[]=[];
  for (const r of [
    {label:"plan-preparation-a",database:a,pool:poolA,removals:trackA},
    {label:"plan-preparation-b",database:b,pool:poolB,removals:trackB},
    {label:"plan-preparation-server",harness:h}
  ]) { try { await closeSuiteResources(r); } catch (e) { errors.push(e); } }
  if (errors.length) throw new AggregateError(errors,"preparation fixture cleanup failed");
});

async function tx<T>(db:Db, work:(t:Tx)=>Promise<T>):Promise<T> {
  const result=await runTransaction(db,work);
  if(result.status!=="committed") throw result.error;
  expect(result.cleanupFailed).toBe(false);
  return result.value;
}
async function fixture(environment:"test"|"live"="test", projectId=project, planKey="pro", schemaName=schema) {
  const scope:PlanReservationScope={projectId,environment,accountId:id(),provider:"stripe",merchantRef:id(),
    installationId:"installation",operatorId:"staff-a"};
  await insert(h.client,schemaName,"merchant_provider_accounts",{id:scope.accountId,project_id:projectId,environment,
    provider:scope.provider,merchant_ref:scope.merchantRef,verified_at:new Date()});
  const approval:PlanReservationApproval={scope,planKey,approvalRef:"approval-a",approvalVersion:"v1",
    expiresAtMs:Date.now()+120_000,predecessor:null,terms:{planKey,revision:1,amountMinor:9_007_199_254_740_993n,
      currency:"USD",interval:"month",productRevision:"v1",features:["reports","export"]}};
  return approval;
}
function ctx(x:PlanReservationApproval,db:Db=a,resolve:PlanReservationContext["authorize"]=async()=>x):PlanReservationContext {
  return {scope:x.scope,database:db,authorize:resolve};
}
function reserve(x:PlanReservationApproval,db:Db=a,resolve?:PlanReservationContext["authorize"]) {
  return reservePlanRevision(ctx(x,db,resolve),{planKey:x.planKey,approvalRef:x.approvalRef});
}
function lease(r:PlanReservationResult):CommandLease {
  expect(r.status).toBe("reserved");
  if(r.status!=="reserved") throw new Error("reservation expected");
  return r.lease;
}
function another(x:PlanReservationApproval):PlanReservationApproval {
  return {...x,approvalRef:"approval-b",approvalVersion:"v2",scope:{...x.scope,operatorId:"staff-b"}};
}
async function existing(x:PlanReservationApproval,revision:number) {
  const t=x.terms,s=x.scope;
  return tx(a,tq=>persistPlanRevision(tq,{projectId:s.projectId,environment:s.environment,accountId:s.accountId,
    providerPlanId:id(),...t,features:[...t.features],revision}));
}
async function rows(x:PlanReservationApproval, schemaName=schema) {
  return (await h.client.query(`SELECT * FROM ${schemaName}.idempotency_keys WHERE project_id=$1 AND environment=$2
    AND owner_scope=$3 AND operation_kind='plan.reserve.v1' ORDER BY business_key`,[x.scope.projectId,x.scope.environment,x.scope.accountId])).rows;
}
async function snapshot() {
  const names=["projects","merchant_provider_accounts","provider_plans","subscriptions","billing_occurrences",
    "orders","order_revisions","provider_transactions","payments","refunds","purchase_receipts","entitlement_grants",
    "credit_buckets","credit_ledger_entries","subscription_events","payment_events","adjustment_cases","rqxp_schema_migrations"];
  const result:unknown[]=[];
  for(const name of names)result.push((await h.client.query(`SELECT row_to_json(t)::text AS data FROM ${schema}.${name} t ORDER BY 1`)).rows);
  return result;
}
async function waitBlocked(pid:number) {
  const deadline=Date.now()+3000;
  while(Date.now()<deadline) {
    const q=await h.client.query<{n:number}>("SELECT cardinality(pg_blocking_pids($1)) AS n",[pid]);
    if(q.rows[0]!.n>0)return;
    await new Promise(r=>setTimeout(r,15));
  }
  throw new Error("expected an observed PostgreSQL lock wait");
}
async function hold(work:(c:Client)=>Promise<unknown>) {
  const c=await h.connect();
  await c.query("BEGIN");
  try { await work(c); return c; } catch(e) { await c.query("ROLLBACK"); await h.close(c); throw e; }
}
async function unblock(c:Client) {
  await c.query("ROLLBACK"); await h.close(c);
}
async function pid(p:Pool) {return Number((await p.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);}
async function expire(l:CommandLease) {
  await h.client.query(`UPDATE ${schema}.idempotency_keys SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1`,[l.commandId]);
}

function prepare(x:PlanReservationApproval,l:CommandLease,db:Db=a,resolve?:PlanReservationContext["authorize"]) {
  return preparePlanRevision(ctx(x,db,resolve),{planKey:x.planKey,approvalRef:x.approvalRef},l);
}
function load(x:PlanReservationApproval,l:CommandLease,db:Db=b,authorizeRecovery:PlanPreparationRecoveryContext["authorizeRecovery"]=async()=>true) {
  return loadPreparedPlanRevision({scope:x.scope,database:db,authorizeRecovery},l.commandId);
}
async function prepared(l:CommandLease) {
  return (await h.client.query(`SELECT * FROM ${schema}.plan_preparations WHERE command_id=$1`,[l.commandId])).rows;
}
function stableCommand(row:Record<string,unknown>) {
  const stable={...row};delete stable.lease_until;
  return stable;
}

test("one immutable lossless preparation; authorized restart recovers facts, replay returns same ID",async()=>{
  const x=await fixture(),before=await snapshot(),l=lease(await reserve(x));
  const command=(await rows(x))[0]!;
  expect(await load(x,l)).toEqual({status:"missing"});
  const result=await prepare(x,l);
  expect(result.status).toBe("prepared");
  const saved=await prepared(l);
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({command_id:l.commandId,amount_minor:"9007199254740993",product_revision:"v1",
    features:["export","reports"],revision:1,format_version:1,hash_version:1,predecessor_id:null,predecessor_revision:null});
  expect(saved[0].id).not.toBe(l.commandId);
  expect(JSON.stringify(saved)).not.toContain(x.approvalRef);
  expect(stableCommand((await rows(x))[0]!)).toEqual(stableCommand(command));
  expect(await prepare(x,l,b)).toEqual(result);
  expect(await prepared(l)).toEqual(saved);
  const restart=pool("preparation-restarted"),removals=trackPoolRemovals(restart),db=database(restart);
  try {
    let calls=0;
    const loaded=await loadPreparedPlanRevision({scope:x.scope,database:db,authorizeRecovery:async(_t,s,c)=>{
      calls++;expect(s).toEqual(x.scope);expect(c).toBe(l.commandId);return true;
    }},l.commandId);
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(loaded).toEqual({status:"prepared",material:{preparationId:saved[0].id,commandId:l.commandId,
      predecessor:null,terms:{...x.terms,features:["export","reports"]}}});
    expect(await load(x,l,db,async()=>false)).toEqual({status:"unavailable",reason:"not_authorized"});
  } finally {await closeSuiteResources({label:"preparation-restart",database:db,pool:restart,removals});}
  expect(await snapshot()).toEqual(before);
});

test("later revision with numeric product revision, exact predecessor and no provider plan creation",async()=>{
  const x=await fixture(),p=await existing(x,1);
  const forward={...x,predecessor:{revisionId:p.id,revision:1},terms:{...x.terms,revision:2,productRevision:7}};
  const before=await snapshot(),l=lease(await reserve(forward));
  expect((await prepare(forward,l)).status).toBe("prepared");
  expect((await prepared(l))[0]).toMatchObject({predecessor_id:p.id,predecessor_revision:1,revision:2,product_revision:7});
  expect(await load(forward,l)).toMatchObject({status:"prepared",material:{predecessor:forward.predecessor,terms:{productRevision:7}}});
  expect(await snapshot()).toEqual(before);
});

test("two separate preparers converge on one row; new generation reuses immutable terms",async()=>{
  const x=await fixture(),before=await snapshot(),l=lease(await reserve(x));
  const replies=await Promise.all([prepare(x,l),prepare(x,l,b)]);
  expect(replies[0]).toMatchObject({status:"prepared"});expect(replies[1]).toEqual(replies[0]);
  const saved=await prepared(l);expect(saved).toHaveLength(1);
  await tx(a,t=>releaseCommand(t,l));
  const y=another(x),next=lease(await reserve(y,b));
  expect(next.commandId).toBe(l.commandId);
  expect(await prepare(x,l)).toEqual({status:"busy"});
  expect(await prepare(y,next,b)).toEqual(replies[0]);
  expect(await load(y,next,b,async()=>false)).toEqual({status:"unavailable",reason:"not_authorized"});
  expect(await load(y,next,b,async()=>true)).toMatchObject({status:"prepared",material:{commandId:l.commandId}});
  expect(await prepared(l)).toEqual(saved);
  expect(await snapshot()).toEqual(before);
});

test("expired, altered actor, price, wrong account and mode never insert or renew",async()=>{
  const x=await fixture(),l=lease(await reserve(x)),command=(await rows(x))[0]!;
  const y=another(x);
  expect(await prepare(y,{...l,actorRef:y.scope.operatorId},b)).toEqual({status:"unavailable",reason:"not_authorized"});
  expect(await prepare({...x,terms:{...x.terms,amountMinor:x.terms.amountMinor+1n}},l)).toEqual({status:"conflict"});
  expect(await prepare({...x,scope:{...x.scope,environment:"live"}},l)).toEqual({status:"unavailable",reason:"invalid_request"});
  const other=await fixture();
  expect(await prepare(other,l)).toEqual({status:"unavailable",reason:"invalid_request"});
  expect(await load(other,l)).toEqual({status:"unavailable",reason:"local_unavailable"});
  expect(await prepared(l)).toHaveLength(0);
  expect((await rows(x))[0]).toEqual(command);
  await expire(l);
  expect(await prepare(x,l)).toEqual({status:"busy"});
  expect(await prepared(l)).toHaveLength(0);
});

test.each(["revoked","changed-approval","reverified","disabled","stale-predecessor"] as const)
("real plan lock wait rejects %s and rolls renewal back",async kind=>{
  const x=await fixture(),l=lease(await reserve(x)),command=(await rows(x))[0]!,s=x.scope;
  let approved:PlanReservationApproval|null=x;
  const key=JSON.stringify(["plan.reservation.v1",schema,s.projectId,s.environment,s.accountId,x.planKey]);
  const c=await hold(q=>q.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[key]));
  const waiter=await pid(poolB);
  const pending=prepare(x,l,b,async()=>approved);
  try {
    await waitBlocked(waiter);
    if(kind==="revoked")approved=null;
    if(kind==="changed-approval")approved={...x,approvalVersion:"changed"};
    if(kind==="reverified")await h.client.query(`UPDATE ${schema}.merchant_provider_accounts SET verified_at=clock_timestamp() WHERE id=$1`,[s.accountId]);
    if(kind==="disabled")await h.client.query(`UPDATE ${schema}.merchant_provider_accounts SET disabled_at=clock_timestamp() WHERE id=$1`,[s.accountId]);
    if(kind==="stale-predecessor")await existing(x,1);
  } finally {await unblock(c);}
  expect(await pending).toEqual({status:"unavailable",reason:kind==="stale-predecessor"?"stale_predecessor":"not_authorized"});
  expect(await prepared(l)).toHaveLength(0);
  expect((await rows(x))[0]).toEqual(command);
});

test("authorization revoked on recovery lock wait denies private facts",async()=>{
  const x=await fixture(),l=lease(await reserve(x));expect((await prepare(x,l)).status).toBe("prepared");
  const s=x.scope, key=JSON.stringify(["plan.reservation.v1",schema,s.projectId,s.environment,s.accountId,x.planKey]);
  const c=await hold(q=>q.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[key]));
  let allowed=true;
  const waiter=await pid(poolB),pending=load(x,l,b,async()=>allowed);
  try{await waitBlocked(waiter);allowed=false;} finally{await unblock(c);}
  expect(await pending).toEqual({status:"unavailable",reason:"not_authorized"});
  expect(await prepared(l)).toHaveLength(1);
});

test("rebound merchant/installation, invalid hash and changed stored terms fail closed",async()=>{
  const x=await fixture(),l=lease(await reserve(x));expect((await prepare(x,l)).status).toBe("prepared");
  expect(await load({...x,scope:{...x.scope,installationId:"other"}},l)).toEqual({status:"unavailable",reason:"local_unavailable"});
  const s=x.scope;
  await h.client.query(`UPDATE ${schema}.merchant_provider_accounts SET merchant_ref=$2 WHERE id=$1`,[s.accountId,id()]);
  expect(await load(x,l)).toEqual({status:"unavailable",reason:"not_authorized"});
  await h.client.query(`UPDATE ${schema}.merchant_provider_accounts SET merchant_ref=$2 WHERE id=$1`,[s.accountId,s.merchantRef]);
  // Isolated owner corruption fixture only. Runtime cannot perform these actions.
  await h.client.query(`ALTER TABLE ${schema}.plan_preparations DISABLE TRIGGER protect_history`);
  try {
    await h.client.query(`UPDATE ${schema}.plan_preparations SET amount_minor=amount_minor+1 WHERE command_id=$1`,[l.commandId]);
    expect(await load(x,l)).toEqual({status:"unavailable",reason:"local_unavailable"});
    expect(await prepare(x,l)).toEqual({status:"unavailable",reason:"local_unavailable"});
  } finally {await h.client.query(`ALTER TABLE ${schema}.plan_preparations ENABLE TRIGGER protect_history`);}
  const second=await fixture(),z=lease(await reserve(second));
  await h.client.query(`UPDATE ${schema}.idempotency_keys SET hash_version=99 WHERE id=$1`,[z.commandId]);
  expect(await load(second,z)).toEqual({status:"recovery_required"});
});

test.each(["pending","review","completed","rejected"] as const)("no prepared result on %s command",async state=>{
  const x=await fixture(),l=lease(await reserve(x));expect((await prepare(x,l)).status).toBe("prepared");
  await h.client.query(`UPDATE ${schema}.idempotency_keys SET state=$2 WHERE id=$1`,[l.commandId,state]);
  expect(await load(x,l)).toEqual({status:"recovery_required"});
  expect((await prepare(x,l)).status).not.toBe("prepared");
  expect(await prepared(l)).toHaveLength(1);
});

test.each(["lost-commit","confirmed-rollback","release-failure"] as const)("preparation PostgreSQL controlled %s",async fault=>{
  const x=await fixture(),before=await snapshot(),l=lease(await reserve(x)),p=pool("preparation-fault-"+fault),removals=trackPoolRemovals(p);
  const wrapped:PgPoolLike={
    query:()=>{throw new Error("checked-out connection required");},
    async connect(){
      const c=await p.connect();
      return {
        async query<Row>(q:PgQueryConfig){
          if(fault==="confirmed-rollback"&&q.text==="COMMIT") {
            expect((await c.query("ROLLBACK")).command).toBe("ROLLBACK");
            throw Object.assign(new Error("synthetic PG serialization failure"),{code:"40001"});
          }
          const v=await c.query({text:q.text,values:[...(q.values??[])],...(q.types===undefined?{}:{types:q.types})});
          if(fault==="lost-commit"&&q.text==="COMMIT")throw Object.assign(new Error("synthetic lost reply"),{code:"ECONNRESET"});
          return {command:v.command,rows:v.rows as Row[],rowCount:v.rowCount};
        },
        release(error){c.release(error);if(fault==="release-failure")throw new Error("synthetic cleanup failure");}
      };
    }
  };
  const db=database(wrapped);
  try {
    expect(await prepare(x,l,db)).toEqual({status:fault==="confirmed-rollback"?"rolled_back":"outcome_unknown"});
    const saved=await prepared(l);
    if(fault==="confirmed-rollback"){
      expect(saved).toHaveLength(0);expect(await load(x,l)).toEqual({status:"missing"});
    } else {
      expect(saved).toHaveLength(1);
      expect(await load(x,l)).toMatchObject({status:"prepared",material:{preparationId:saved[0].id}});
    }
    expect((await prepare(x,l,b)).status).toBe("prepared");
    expect(await prepared(l)).toHaveLength(1);
    expect((await rows(x))[0]).toMatchObject({id:l.commandId,state:"claimed",resource_id:null,outcome:null,generation:"1"});
    expect(await snapshot()).toEqual(before);
  } finally {await closeSuiteResources({label:"preparation-"+fault,database:db,pool:p,removals});}
});

test("tenant and mode isolation on separate installed schemas",async()=>{
  const x=await fixture(),l=lease(await reserve(x));expect((await prepare(x,l)).status).toBe("prepared");
  const live=await fixture("live"),ll=lease(await reserve(live));
  expect(await load(live,l)).toEqual({status:"unavailable",reason:"local_unavailable"});
  expect((await prepare(live,ll)).status).toBe("prepared");
  const tenant="prep_second_installation";await installPreparationSchema(h,tenant);
  const tenantProject=(await h.client.query<{id:string}>(`SELECT id FROM ${tenant}.projects`)).rows[0]!.id;
  const other=await fixture("test",tenantProject,"pro",tenant),p=pool("preparation-tenant"),removals=trackPoolRemovals(p),db=database(p,tenant);
  try {
    const ol=lease(await reserve(other,db));
    expect(await load(other,l,db)).toEqual({status:"unavailable",reason:"local_unavailable"});
    expect(await load(x,l,db)).toEqual({status:"unavailable",reason:"not_authorized"});
    expect((await prepare(other,ol,db)).status).toBe("prepared");
    expect(await load(other,ol,db)).toMatchObject({status:"prepared",material:{commandId:ol.commandId}});
  } finally {await closeSuiteResources({label:"preparation-tenant",database:db,pool:p,removals});}
});

test("preparation expires while waiting on actual advisory lock",async()=>{
  const x=await fixture(),l=lease(await reserve(x)),command=(await rows(x))[0]!,s=x.scope;
  // A new approved authorization for identical business terms may have a shorter trusted expiry.
  const short={...x,expiresAtMs:Date.now()+1500};
  const key=JSON.stringify(["plan.reservation.v1",schema,s.projectId,s.environment,s.accountId,x.planKey]);
  const holder=await hold(c=>c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[key]));
  const waiter=await pid(poolB),pending=prepare(short,l,b);
  try {
    await waitBlocked(waiter);
    const deadline=Date.now()+2500;
    let expired=false;
    while(Date.now()<deadline){
      const r=await h.client.query<{expired:boolean}>("SELECT clock_timestamp() >= to_timestamp($1::double precision/1000) AS expired",[short.expiresAtMs]);
      if(r.rows[0]!.expired){expired=true;break;}
      await new Promise(r=>setTimeout(r,15));
    }
    expect(expired).toBe(true);
  } finally {await unblock(holder);}
  expect(await pending).toEqual({status:"unavailable",reason:"not_authorized"});
  expect(await prepared(l)).toHaveLength(0);
  expect((await rows(x))[0]).toEqual(command);
});

test("competing independently committed target insert cannot replace the original command or mint two snapshots",async()=>{
  const x=await fixture(),l=lease(await reserve(x)),command=(await rows(x))[0]!,s=x.scope;
  const competing=id();
  // Deliberately corrupt synthetic server state: another command with a nonnatural key
  // cannot become a valid preparation through the trusted entry point.
  await insert(h.client,schema,"idempotency_keys",{id:competing,project_id:s.projectId,environment:s.environment,
    owner_scope:s.accountId,operation_kind:"plan.reserve.v1",business_key:"fixture-conflict",hash_version:1,
    request_hash:command.request_hash,state:"claimed"});
  const contender=await hold(c=>insert(c,schema,"plan_preparations",{id:id(),command_id:competing,project_id:s.projectId,
    environment:s.environment,account_id:s.accountId,installation_id:s.installationId,provider:s.provider,
    plan_key:x.planKey,revision:x.terms.revision,predecessor_id:null,predecessor_revision:null,amount_minor:x.terms.amountMinor.toString(),
    currency:x.terms.currency,billing_interval:x.terms.interval,product_revision:JSON.stringify(x.terms.productRevision),
    features:JSON.stringify(["export","reports"]),format_version:1,hash_version:1,request_hash:command.request_hash}));
  const waiter=await pid(poolB),pending=prepare(x,l,b);
  try{await waitBlocked(waiter);await contender.query("COMMIT");}
  finally{await h.close(contender);}
  expect(await pending).toEqual({status:"conflict"});
  expect(await prepared(l)).toHaveLength(0);
  expect((await rows(x)).find(r=>r.id===l.commandId)).toEqual(command);
  expect((await h.client.query(`SELECT count(*)::int AS n FROM ${schema}.plan_preparations WHERE account_id=$1 AND plan_key=$2`,[s.accountId,x.planKey])).rows[0].n).toBe(1);
  expect(await loadPreparedPlanRevision({scope:s,database:a,authorizeRecovery:async()=>true},competing)).toEqual({status:"unavailable",reason:"local_unavailable"});
});

test("isolated owner-corrupted stored hash version cannot authorize recovery or replay",async()=>{
  const corrupted="prep_corrupt_fixture";await installPreparationSchema(h,corrupted);
  const pId=(await h.client.query<{id:string}>(`SELECT id FROM ${corrupted}.projects`)).rows[0]!.id;
  const x=await fixture("test",pId,"pro",corrupted),p=pool("preparation-corrupt"),removals=trackPoolRemovals(p),db=database(p,corrupted);
  try {
    const l=lease(await reserve(x,db));expect((await prepare(x,l,db)).status).toBe("prepared");
    // Deliberately damage a disposable owner's isolated schema; production has no such bypass.
    await asRole(h,roles.owner,async c=>{
      const fk=(await c.query<{conname:string}>(`SELECT conname FROM pg_constraint WHERE conrelid=$1::regclass
        AND confrelid=$2::regclass`,[`${corrupted}.plan_preparations`,`${corrupted}.idempotency_keys`])).rows[0]!.conname;
      expect(fk).toMatch(/^[a-z0-9_]+$/);
      await c.query(`ALTER TABLE ${corrupted}.plan_preparations DROP CONSTRAINT "${fk}", DROP CONSTRAINT plan_preparations_hash_version_check`);
      await c.query(`ALTER TABLE ${corrupted}.plan_preparations DISABLE TRIGGER protect_history`);
      await c.query(`UPDATE ${corrupted}.plan_preparations SET hash_version=99 WHERE command_id=$1`,[l.commandId]);
      await c.query(`ALTER TABLE ${corrupted}.plan_preparations ENABLE TRIGGER protect_history`);
    });
    expect(await load(x,l,db)).toEqual({status:"unavailable",reason:"local_unavailable"});
    expect(await prepare(x,l,db)).toEqual({status:"unavailable",reason:"local_unavailable"});
  } finally {await closeSuiteResources({label:"preparation-corrupt",database:db,pool:p,removals});}
});

// Negative recovery results disclose private facts too. Force an observed table lock
// wait using separate clients, and prove that recovery itself never changes durable state.
async function recoverySnapshot() {
  const financial=await snapshot();
  const durable:unknown[]=[];
  for (const name of ["idempotency_keys","plan_preparations","audit_logs"])
    durable.push((await h.client.query(`SELECT row_to_json(t)::text AS data FROM ${schema}.${name} t ORDER BY 1`)).rows);
  return {financial,durable};
}

async function changeRecoveryAccount(x:PlanReservationApproval,kind:"disabled"|"reverified",before:Awaited<ReturnType<typeof recoverySnapshot>>) {
  const change=kind==="disabled"?"disabled_at=clock_timestamp()":"verified_at=verified_at+interval '1 microsecond'";
  const result=await h.client.query(`UPDATE ${schema}.merchant_provider_accounts SET ${change} WHERE id=$1`,[x.scope.accountId]);
  expect(result.rowCount).toBe(1);
  // Account mutation is the sole deliberate fixture change; take its exact updated
  // projection while recovery is still blocked, then compare all rows after it finishes.
  before.financial[1]=(await h.client.query(`SELECT row_to_json(t)::text AS data FROM ${schema}.merchant_provider_accounts t ORDER BY 1`)).rows;
}

test.each(["unchanged","revoked","disabled","reverified","present-revoked"] as const)(
  "recovery waits for preparation lookup %s",async kind=>{
    const x=await fixture(),l=lease(await reserve(x));
    if(kind==="present-revoked") expect((await prepare(x,l)).status).toBe("prepared");
    const before=await recoverySnapshot(),waiter=await pid(poolB);
    const holder=await hold(c=>c.query(`LOCK TABLE ${schema}.plan_preparations IN ACCESS EXCLUSIVE MODE`));
    let allowed=true;
    const pending=load(x,l,b,async()=>allowed);
    try {
      await waitBlocked(waiter);
      if(kind==="disabled" || kind==="reverified") await changeRecoveryAccount(x,kind,before);
      if(kind==="revoked" || kind==="present-revoked") allowed=false;
    } finally {
      await unblock(holder);
      await pending;
    }
    const outcome=await pending;
    console.log("RECOVERY_LOOKUP",kind,outcome.status,outcome.status==="unavailable"?outcome.reason:"");
    expect(await recoverySnapshot()).toEqual(before);
    expect(outcome).toEqual(kind==="unchanged"?{status:"missing"}:{status:"unavailable",reason:"not_authorized"});
  });

test.each(["stale","revoked-while-stale","disabled-while-stale","revoked-while-current"] as const)(
  "recovery predecessor lookup %s",async kind=>{
    const x=await fixture(),l=lease(await reserve(x));
    expect((await prepare(x,l)).status).toBe("prepared");
    if(kind!=="revoked-while-current") await existing(x,1);
    const before=await recoverySnapshot(),waiter=await pid(poolB);
    const holder=await hold(c=>c.query(`LOCK TABLE ${schema}.provider_plans IN ACCESS EXCLUSIVE MODE`));
    let allowed=true;
    const pending=load(x,l,b,async()=>allowed);
    try {
      await waitBlocked(waiter);
      if(kind==="disabled-while-stale") await changeRecoveryAccount(x,"disabled",before);
      if(kind==="revoked-while-stale" || kind==="revoked-while-current") allowed=false;
    } finally {
      await unblock(holder);
      await pending;
    }
    const outcome=await pending;
    console.log("RECOVERY_PREDECESSOR",kind,outcome.status,outcome.status==="unavailable"?outcome.reason:"");
    expect(await recoverySnapshot()).toEqual(before);
    expect(outcome).toEqual({status:"unavailable",reason:kind==="stale"?"stale_predecessor":"not_authorized"});
  });
