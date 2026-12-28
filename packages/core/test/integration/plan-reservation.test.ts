import { Pool, type Client } from "pg";
import { afterAll, beforeAll, expect, test } from "vitest";
import { persistPlanRevision } from "../../src/domain/subscriptions/plans";
import { parseConfig } from "../../src/foundation/config";
import { createDatabaseClientFromConfig, type DatabaseClient, type PgPoolLike, type PgQueryConfig } from "../../src/infra/database/client";
import type { DatabaseSchema } from "../../src/infra/database/schema";
import { runTransaction, type DatabaseTransaction } from "../../src/infra/database/transaction";
import { generateUuidV7 as id } from "../../src/infra/database/uuid";
import { releaseCommand, renewCommand, type CommandLease } from "../../src/orchestration/idempotency/commands";
import { hashIntent } from "../../src/orchestration/idempotency/intent";
import { reservePlanRevision, type PlanReservationContext, type PlanReservationResult } from "../../src/orchestration/plans/reservation";
import { planReservationCommand, snapshotReservationApproval, type PlanReservationApproval,
  type PlanReservationScope } from "../../src/orchestration/plans/reservation-intent";
import { financialGraph, insert, insertGraph, install, provision, roles } from "./initial-schema-fixtures";
import { closeSuiteResources, trackPoolRemovals, type PoolRemovals } from "./pool-cleanup";
import { startPostgres, type PostgresHarness } from "./postgres";

type Db = DatabaseClient<DatabaseSchema>;
type Tx = DatabaseTransaction<DatabaseSchema>;
const schema = "plan_reservation_test";
let h: PostgresHarness, project: string;
let poolA: Pool, poolB: Pool, a: Db, b: Db, trackA: PoolRemovals, trackB: PoolRemovals;

function pool(name: string) { return new Pool({connectionString:h.databaseUrl,max:1,
  options:`-c role=${roles.runtime}`,application_name:name}); }
function database(p: Pool | PgPoolLike, schemaName=schema) {
  return createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",database:p,schema:schemaName}));
}
beforeAll(async () => {
  h = await startPostgres();
  await provision(h); await install(h,schema);
  project = (await h.client.query<{id:string}>(`SELECT id FROM ${schema}.projects`)).rows[0]!.id;
  poolA=pool("reservation-a"); poolB=pool("reservation-b");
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
    {label:"plan-reservation-a",database:a,pool:poolA,removals:trackA},
    {label:"plan-reservation-b",database:b,pool:poolB,removals:trackB},
    {label:"plan-reservation-server",harness:h}
  ]) { try { await closeSuiteResources(r); } catch (e) { errors.push(e); } }
  if (errors.length) throw new AggregateError(errors,"reservation fixture cleanup failed");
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
async function audits(commandId:string) {
  return (await h.client.query(`SELECT action, actor_ref, outcome FROM ${schema}.audit_logs WHERE command_ref=$1 ORDER BY created_at,id`,[commandId])).rows;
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

test("restricted first reservation stores only one digest/lease, never placeholder plan or terms; exact retry busy",async()=>{
  const x=await fixture(),before=await snapshot();
  const l=lease(await reserve(x)); const saved=(await rows(x))[0]!;
  expect(saved).toMatchObject({id:l.commandId,state:"claimed",resource_id:null,outcome:null,safe_response:null,
    owner_scope:x.scope.accountId,generation:"1",attempts:1,hash_version:1});
  const c=planReservationCommand(snapshotReservationApproval(x,x.scope,x));
  expect(saved.business_key).toBe(c.keys.derived);
  expect(saved.request_hash).toBe(hashIntent(c.intent));
  expect(JSON.stringify(saved)).not.toContain(x.approvalRef);
  expect(JSON.stringify(saved)).not.toContain(x.terms.amountMinor.toString());
  expect(await reserve(x,b)).toEqual({status:"busy"});
  expect(await reserve(another(x),b)).toEqual({status:"busy"});
  expect(await reserve({...x,terms:{...x.terms,amountMinor:x.terms.amountMinor+1n}},b)).toEqual({status:"conflict"});
  expect((await rows(x)).length).toBe(1);
  expect(await audits(l.commandId)).toEqual([
    {action:"command.claim",actor_ref:"staff-a",outcome:"execute"},
    {action:"command.claim",actor_ref:"staff-a",outcome:"in_progress"},
    {action:"command.claim",actor_ref:"staff-b",outcome:"in_progress"},
    {action:"command.claim",actor_ref:"staff-a",outcome:"conflict"}]);
  expect(await snapshot()).toEqual(before);
});

test.each([false,true])("simultaneous callers same natural target converge (different actor %s)",async different=>{
  const x=await fixture(), before=await snapshot();
  const other=different?another(x):{...x,approvalRef:"approval-b"};
  const results=await Promise.all([reserve(x,a),reserve(other,b)]);
  expect(results.map(r=>r.status).sort()).toEqual(["busy","reserved"]);
  expect((await rows(x)).length).toBe(1);
  expect((await rows(x))[0]).toMatchObject({generation:"1",attempts:1,state:"claimed",resource_id:null});
  expect(await snapshot()).toEqual(before);
});

test("simultaneous conflicting prices for one target persist only the winner and audit conflict",async()=>{
  const x=await fixture(),before=await snapshot();
  const other={...another(x),terms:{...x.terms,amountMinor:x.terms.amountMinor+1n}};
  const results=await Promise.all([reserve(x,a),reserve(other,b)]);
  expect(results.map(r=>r.status).sort()).toEqual(["conflict","reserved"]);
  const saved=await rows(x);
  expect(saved).toHaveLength(1);
  expect(await audits(saved[0].id)).toHaveLength(2);
  expect(await snapshot()).toEqual(before);
});

test("first absence, exact current predecessor and single forward version; stale/foreign/incorrect predecessor never persists claim",async()=>{
  const x=await fixture(), first=await existing(x,1), second=await existing(x,2), before=await snapshot();
  const stale={...x,predecessor:{revisionId:first.id,revision:1},terms:{...x.terms,revision:2}};
  for (const bad of [x,stale,{...x,predecessor:{revisionId:id(),revision:2},terms:{...x.terms,revision:3}},
    {...x,predecessor:{revisionId:second.id,revision:1},terms:{...x.terms,revision:3}},
    {...x,predecessor:{revisionId:second.id,revision:2},terms:{...x.terms,revision:4}}]) {
    expect(await reserve(bad)).toEqual({status:"unavailable",reason:"stale_predecessor"});
    expect(await rows(x)).toHaveLength(0);
  }
  const forward={...x,predecessor:{revisionId:second.id,revision:2},terms:{...x.terms,revision:3}};
  const l=lease(await reserve(forward));
  expect(await reserve({...forward,predecessor:{revisionId:first.id,revision:1}},b)).toEqual({status:"conflict"});
  expect((await rows(x))[0].resource_id).toBeNull();
  expect(await audits(l.commandId)).toHaveLength(2);
  expect(await snapshot()).toEqual(before);
});

test("same natural key in other account, tenant or mode remains independent, not an actor namespace",async()=>{
  const x=await fixture(),other=await fixture(),live=await fixture("live"),tenantSchema="plan_reservation_tenant";
  // Installed schema intentionally supports exactly one default project. A second tenant
  // therefore has its own real installed schema; never weaken the project's CHECK constraint.
  await install(h,tenantSchema);
  const tenant=(await h.client.query<{id:string}>(`SELECT id FROM ${tenantSchema}.projects`)).rows[0]!.id;
  const cross=await fixture("test",tenant,"pro",tenantSchema);
  const tenantPool=pool("reservation-tenant"),removals=trackPoolRemovals(tenantPool),tenantDb=database(tenantPool,tenantSchema);
  const before=await snapshot();
  try {
    const leases=[lease(await reserve(x)),lease(await reserve(other)),lease(await reserve(live)),lease(await reserve(cross,tenantDb))];
    expect(new Set(leases.map(l=>l.commandId)).size).toBe(4);
    const keys=[];
    for(const f of [x,other,live])keys.push((await rows(f))[0].business_key);
    keys.push((await rows(cross,tenantSchema))[0].business_key);
    expect(new Set(keys).size).toBe(1);
    expect(await reserve(cross,a)).toEqual({status:"unavailable",reason:"not_authorized"});
    expect(await reserve(x,tenantDb)).toEqual({status:"unavailable",reason:"not_authorized"});
    expect(await snapshot()).toEqual(before);
  } finally {await closeSuiteResources({label:"reservation-tenant",database:tenantDb,pool:tenantPool,removals});}
});

test("auth before lookup/replay, expiration, wrong account binding, unverified/disabled account deny without identity",async()=>{
  const x=await fixture(),l=lease(await reserve(x));
  expect(await reserve(x,b,async()=>null)).toEqual({status:"unavailable",reason:"not_authorized"});
  expect(await reserve({...x,expiresAtMs:Date.now()-1},b)).toEqual({status:"unavailable",reason:"not_authorized"});
  for(const scope of [{...x.scope,environment:"live" as const},{...x.scope,merchantRef:"different"},
    {...x.scope,provider:"paystack" as const},{...x.scope,accountId:id()}])
    expect(await reserve({...x,scope},b)).toEqual({status:"unavailable",reason:"not_authorized"});
  const before=(await rows(x))[0]!;
  await h.client.query(`UPDATE ${schema}.merchant_provider_accounts SET disabled_at=clock_timestamp() WHERE id=$1`,[x.scope.accountId]);
  expect(await reserve(x,b)).toEqual({status:"unavailable",reason:"not_authorized"});
  await h.client.query(`UPDATE ${schema}.merchant_provider_accounts SET disabled_at=NULL,verified_at=NULL WHERE id=$1`,[x.scope.accountId]);
  expect(await reserve(x,b)).toEqual({status:"unavailable",reason:"not_authorized"});
  expect((await rows(x))[0]).toEqual(before);
  expect(await audits(l.commandId)).toHaveLength(1);
});

test("revocation while waiting for existing command lock hides identity and retains required blocked audit",async()=>{
  const x=await fixture(),l=lease(await reserve(x)), waiter=another(x),before=await snapshot();
  const blocked=await hold(c=>c.query(`SELECT id FROM ${schema}.idempotency_keys WHERE id=$1 FOR UPDATE`,[l.commandId]));
  let revoked=false;
  const bpid=await pid(poolB), p=reserve(waiter,b,async()=>revoked?null:waiter);
  try { await waitBlocked(bpid); revoked=true; }
  finally { await unblock(blocked); }
  expect(await p).toEqual({status:"unavailable",reason:"not_authorized"});
  expect((await rows(x))[0]).toMatchObject({generation:"1",attempts:1});
  expect(await audits(l.commandId)).toContainEqual({action:"command.claim",actor_ref:"staff-b",outcome:"in_progress"});
  expect(await snapshot()).toEqual(before);
});

test.each(["revocation","expiry","disabled","rebound","merchant-rebound","changed-approval","stale-predecessor"] as const)(
  "fresh claim rolls back after a real plan-lock wait on %s",async kind=>{
  const original=await fixture(),x={...original,expiresAtMs:Date.now()+(kind==="expiry"?1500:120_000)};
  const s=x.scope;
  const locked=await hold(c=>c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
    [JSON.stringify(["plan.reservation.v1",schema,s.projectId,s.environment,s.accountId,x.planKey])]));
  let resolved:PlanReservationApproval|null=x;
  const bpid=await pid(poolB), p=reserve(x,b,async()=>resolved);
  try {
    await waitBlocked(bpid);
    if(kind==="revocation")resolved=null;
    if(kind==="expiry"){
      // Wait for the database clock to actually cross the unchanged approval deadline.
      const limit=Date.now()+2500;
      let expired=false;
      while(Date.now()<limit){
        const q=await h.client.query<{expired:boolean}>("SELECT clock_timestamp() >= to_timestamp($1::double precision/1000) AS expired",[x.expiresAtMs]);
        if(q.rows[0]!.expired){expired=true;break;}
        await new Promise(r=>setTimeout(r,15));
      }
      expect(expired).toBe(true);
    }
    if(kind==="changed-approval")resolved={...x,approvalVersion:"revoked-version"};
    if(kind==="disabled")await h.client.query(`UPDATE ${schema}.merchant_provider_accounts SET disabled_at=clock_timestamp() WHERE id=$1`,[s.accountId]);
    if(kind==="merchant-rebound")await h.client.query(`UPDATE ${schema}.merchant_provider_accounts SET merchant_ref=$2 WHERE id=$1`,[s.accountId,id()]);
    if(kind==="rebound")await h.client.query(`UPDATE ${schema}.merchant_provider_accounts SET verified_at=clock_timestamp()-interval '1 minute' WHERE id=$1`,[s.accountId]);
    if(kind==="stale-predecessor")await existing(x,1);
  } finally {await unblock(locked);}
  expect(await p).toEqual({status:"unavailable",reason:kind==="stale-predecessor"?"stale_predecessor":"not_authorized"});
  expect(await rows(x)).toHaveLength(0);
});

test("corrupt predecessor is not absence and unknown saved normalization version never admits a lease",async()=>{
  const x=await fixture(),p=await existing(x,1);
  const matching={...x,predecessor:{revisionId:p.id,revision:1},terms:{...x.terms,revision:2}};
  // The protected plan row cannot be changed. Add an intentionally corrupt higher fixture row instead.
  await insert(h.client,schema,"provider_plans",{id:id(),project_id:x.scope.projectId,environment:x.scope.environment,
    account_id:x.scope.accountId,provider_plan_id:id(),plan_key:x.planKey,revision:2,amount_minor:"1",
    currency:"USD",billing_interval:"month",features:"[]",terms_hash:"corrupt"});
  const before=await snapshot();
  expect(await reserve(matching)).toEqual({status:"unavailable",reason:"local_unavailable"});
  expect(await rows(x)).toHaveLength(0);
  expect(await snapshot()).toEqual(before);
  const other=await fixture(), beforeOther=await snapshot();
  const l=lease(await reserve(other));
  await h.client.query(`UPDATE ${schema}.idempotency_keys SET hash_version=99 WHERE id=$1`,[l.commandId]);
  expect(await reserve(other,b)).toEqual({status:"outcome_unknown"});
  expect((await rows(other))[0]).toMatchObject({hash_version:99,generation:"1",attempts:1});
  expect(await snapshot()).toEqual(beforeOther);
});

test("release, renewal, expiry and restart keep one permanent key and monotonic fenced generation",async()=>{
  const x=await fixture(),before=await snapshot(),one=lease(await reserve(x));
  await tx(a,t=>renewCommand(t,one));
  expect(await reserve(x,b)).toEqual({status:"busy"});
  await tx(a,t=>releaseCommand(t,one));
  const two=lease(await reserve(another(x),b));
  expect(two.commandId).toBe(one.commandId);
  expect(BigInt(two.generation)).toBe(BigInt(one.generation)+1n);
  await expect(tx(a,t=>renewCommand(t,one))).rejects.toMatchObject({code:"IDEMPOTENCY_IN_PROGRESS"});
  await expect(tx(a,t=>releaseCommand(t,one))).rejects.toMatchObject({code:"IDEMPOTENCY_IN_PROGRESS"});
  await expire(two);
  const fresh=pool("reservation-restart"); const removals=trackPoolRemovals(fresh); const db=database(fresh);
  try {
    const three=lease(await reserve(x,db));
    expect(three.commandId).toBe(one.commandId);
    expect(BigInt(three.generation)).toBe(BigInt(two.generation)+1n);
    expect(three.owner).not.toBe(two.owner);
    expect(await rows(x)).toHaveLength(1);
    expect((await rows(x))[0]).toMatchObject({state:"claimed",resource_id:null,outcome:null,attempts:3});
  } finally {await closeSuiteResources({label:"reservation-restart",database:db,pool:fresh,removals});}
  expect(await snapshot()).toEqual(before);
});

test("controlled pending/review/terminal fixtures never grant a new executable lease or fake replay",async()=>{
  for(const state of ["pending","review","completed","rejected","unbound-pending"] as const){
    const x=await fixture(),before=await snapshot(),l=lease(await reserve(x));
    const isPending=state==="pending"||state==="unbound-pending";
    await h.client.query(`UPDATE ${schema}.idempotency_keys SET state=$2,resource_id=$3,outcome=$4,
      lease_owner=NULL,lease_until=NULL WHERE id=$1`,[l.commandId,isPending?"pending":state,
      state==="unbound-pending"||state==="review"?null:id(),state==="completed"?"applied":state==="rejected"?"not_applied":null]);
    const res=await reserve(another(x),b);
    expect(res).toEqual({status:state==="pending"?"recovery_required":"outcome_unknown"});
    const row=(await rows(x))[0]!;
    expect(row.state).toBe(state==="unbound-pending"?"review":isPending?"pending":state);
    expect(row.lease_owner).toBeNull();
    expect((await audits(l.commandId)).length).toBeGreaterThan(1);
    expect(await snapshot()).toEqual(before);
  }
});

test.each(["lost-commit","confirmed-rollback","release-failure"] as const)("real PostgreSQL fault %s never returns uncertain lease",async fault=>{
  const x=await fixture(),before=await snapshot(),p=pool("reservation-fault-"+fault),removals=trackPoolRemovals(p);
  const wrapped:PgPoolLike={
    query:()=>{throw new Error("checked-out connection required");},
    async connect(){
      const c=await p.connect();
      return {
        async query<Row>(q:PgQueryConfig){
          if(fault==="confirmed-rollback"&&q.text==="COMMIT") {
            const rollback=await c.query("ROLLBACK");
            expect(rollback.command).toBe("ROLLBACK");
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
  try{
    expect(await reserve(x,db)).toEqual({status:fault==="confirmed-rollback"?"rolled_back":"outcome_unknown"});
    const saved=await rows(x);
    if(fault==="confirmed-rollback"){
      expect(saved).toHaveLength(0);
      lease(await reserve(x,b));
    }else{
      expect(saved).toHaveLength(1);
      expect(await reserve(x,b)).toEqual({status:"busy"});
      const old=saved[0]!;
      await h.client.query(`UPDATE ${schema}.idempotency_keys SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1`,[old.id]);
      expect(lease(await reserve(x,b)).commandId).toBe(old.id);
    }
    expect(await rows(x)).toHaveLength(1);
    expect(await snapshot()).toEqual(before);
  }finally{await closeSuiteResources({label:"reservation-"+fault,database:db,pool:p,removals});}
});
