import { Pool, type Client } from "pg";
import { afterAll,beforeAll,expect,test } from "vitest";
import { startPostgres,type PostgresHarness } from "./postgres";
import { createMigrationAuthority,runMigrations } from "../../src/infra/database/migrations/runner";
import { installationMigrations as throughV6 } from "../../src/infra/database/migrations/006_plan_preparations";
import { installationMigrations } from "../../src/infra/database/migrations/007_plan_bindings";
import { asRole,financialGraph,insert,insertGraph,installPreparationSchema,ownerPool,provision,roles } from "./owner-integration-fixtures";
import { parseConfig } from "../../src/foundation/config";
import { createDatabaseClientFromConfig,type PgPoolLike,type PgQueryConfig } from "../../src/infra/database/client";
import type { DatabaseSchema } from "../../src/infra/database/schema";
import { runTransaction,type DatabaseTransaction } from "../../src/infra/database/transaction";
import { claimCommand,completeLocalCommand } from "../../src/orchestration/idempotency/commands";
import { reservePlanRevision,type PlanReservationContext } from "../../src/orchestration/plans/reservation";
import { preparePlanRevision } from "../../src/orchestration/plans/preparation";
import { bindPlanRevision,loadBoundPlanRevision } from "../../src/orchestration/plans/binding";
import type { PlanReservationApproval,PlanReservationScope } from "../../src/orchestration/plans/reservation-intent";
import { persistPlanRevision } from "../../src/domain/subscriptions/plans";
import { closeSuiteResources,trackPoolRemovals } from "./pool-cleanup";
import { generateUuidV7 as id } from "../../src/infra/database/uuid";
let h:PostgresHarness;
beforeAll(async()=>{h=await startPostgres();await provision(h);});
afterAll(async()=>{await h?.stop();});
type PreflightReceipt={errors:{code:string;message:string}[];rollback:boolean};
async function upgrade(schema:string,limit=10000,receipt?:PreflightReceipt){
 const pool=ownerPool(h);
 // Inspect the actual driver rejection in the disposable test, not the sanitized public error.
 const observed:PgPoolLike={query:()=>{throw Error("checked-out connection required");},async connect(){
  const c=await pool.connect();return {async query<Row>(q:PgQueryConfig){
   try{const r=await c.query({text:q.text,values:[...(q.values??[])],...(q.types===undefined?{}:{types:q.types})});
    if(q.text==="ROLLBACK"&&receipt)receipt.rollback=r.command==="ROLLBACK";
    return {command:r.command,rows:r.rows as Row[],rowCount:r.rowCount};
   }catch(e){if(receipt&&q.text.includes("DO $preflight$")){const error=e as {code:string;message:string};receipt.errors.push({code:error.code,message:error.message});}throw e;}
  },release:error=>c.release(error)};
 }};
 const authority=createMigrationAuthority({pool:receipt?observed:pool,schema,expectedOwner:roles.owner});
 try{return await runMigrations({authority,migrations:installationMigrations(roles),installationRoles:roles,lockTimeoutMs:limit});}
 finally{await authority.close();await pool.end();}
}
async function history(schema:string){return (await h.client.query(`SELECT version,name,checksum,applied_at::text FROM ${schema}.rqxp_schema_migrations ORDER BY version`)).rows;}
async function seed(schema:string,state="claimed"){
 const project=(await h.client.query(`SELECT id FROM ${schema}.projects`)).rows[0].id as string,command=id(),account=id();
 await insert(h.client,schema,"merchant_provider_accounts",{id:account,project_id:project,environment:"test",provider:"stripe",merchant_ref:id(),verified_at:new Date()});
 await insert(h.client,schema,"idempotency_keys",{id:command,project_id:project,environment:"test",owner_scope:account,operation_kind:"plan.reserve.v1",business_key:"plan-v1:"+"a".repeat(64),hash_version:1,request_hash:"b".repeat(64),state});
 return {project,command,account};
}
test("M01/M02 v6 prefix exact, populated upgrade and replay preserve old state and ACL",async()=>{
 const s="binding_upgrade";await installPreparationSchema(h,s);const f=await seed(s);await insertGraph(h.client,s,financialGraph(f.project));
 const names=["idempotency_keys","merchant_provider_accounts","provider_plans","subscriptions","payments","plan_preparations"];
 const snap=()=>Promise.all(names.map(async n=>(await h.client.query(`SELECT row_to_json(t)::text AS data FROM ${s}.${n} t ORDER BY 1`)).rows));
 const acl=async()=>(await h.client.query("SELECT relname,relacl::text FROM pg_class WHERE relnamespace=$1::regnamespace AND relkind IN ('r','v') AND relname<>'plan_bindings' ORDER BY relname",[s])).rows;
 const before=await history(s),rows=await snap(),grants=await acl();
 expect(installationMigrations(roles).slice(0,6)).toEqual(throughV6(roles));
 expect(await upgrade(s)).toMatchObject({status:"applied",applied:[{version:7}]});
 expect((await history(s)).slice(0,6)).toEqual(before);expect(await snap()).toEqual(rows);expect(await acl()).toEqual(grants);
 const all=await history(s);expect(await upgrade(s)).toMatchObject({status:"applied",applied:[]});expect(await history(s)).toEqual(all);
 const actual=(await h.client.query(`SELECT a.grantee::regrole::text AS role,a.privilege_type FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a WHERE c.oid=$1::regclass AND a.grantee<>c.relowner ORDER BY 1,2`,[`${s}.plan_bindings`])).rows;
 expect(actual).toEqual([{role:roles.runtime,privilege_type:"INSERT"},{role:roles.runtime,privilege_type:"SELECT"}]);
});
for(const state of ["pending","review","completed","rejected"])test(`M03 preflight fails closed on historical ${state}`,async()=>{
 const s="binding_bad_"+state;await installPreparationSchema(h,s);await seed(s,state);const before=await history(s);
 await expect(upgrade(s)).rejects.toBeDefined();expect(await history(s)).toEqual(before);
 expect((await h.client.query("SELECT to_regclass($1) AS rel",[`${s}.plan_bindings`])).rows[0].rel).toBeNull();
});
test("M04 actual concurrent v6 writer blocks migration, committed bad state is seen before guard installation",async()=>{
 const s="binding_race";await installPreparationSchema(h,s);const f=await seed(s);const before=await history(s);
 const c=await h.connect();await c.query("BEGIN");await c.query(`UPDATE ${s}.idempotency_keys SET state='review' WHERE id=$1`,[f.command]);
 const migrating=upgrade(s);
 const rejected=expect(migrating).rejects.toBeDefined();
 try{
   const deadline=Date.now()+3000;let blocked=false;
   while(Date.now()<deadline){const r=await h.client.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE 'LOCK TABLE %idempotency_keys%'");if(r.rows[0].n>0){blocked=true;break;}await new Promise(r=>setTimeout(r,15));}
   expect(blocked).toBe(true);await c.query("COMMIT");
 }finally{await c.query("ROLLBACK");await h.close(c);}
 await rejected;expect(await history(s)).toEqual(before);
});
test("M04 lock timeout rollback, two installers serialize, no extra grants",async()=>{
 const s="binding_rollback";await installPreparationSchema(h,s);const before=await history(s);
 const c=await h.connect();await c.query("BEGIN");await c.query(`LOCK TABLE ${s}.audit_logs IN ACCESS EXCLUSIVE MODE`);
 try{await expect(upgrade(s,200)).rejects.toBeDefined();expect(await history(s)).toEqual(before);}
 finally{await c.query("ROLLBACK");await h.close(c);}
 const results=await Promise.all([upgrade(s),upgrade(s)]);expect(results.every(r=>r.status==="applied")).toBe(true);
 expect((await history(s)).length).toBe(7);expect((await history(s)).slice(0,6)).toEqual(before);
 await asRole(h,roles.runtime,async c=>{await expect(c.query(`SELECT * FROM ${s}.encrypted_secrets`)).rejects.toMatchObject({code:"42501"});});
});


/** Complete historical inventory for rollback: immutable source rows, ACL/catalog identity and audit evidence. */
async function rollbackSnapshot(s:string) {
 const relations=(await h.client.query("SELECT relname,relkind,relacl::text FROM pg_class WHERE relnamespace=$1::regnamespace ORDER BY relname",[s])).rows;
 const functions=(await h.client.query("SELECT proname,proacl::text FROM pg_proc WHERE pronamespace=$1::regnamespace ORDER BY proname",[s])).rows;
 const triggers=(await h.client.query("SELECT c.relname,t.tgname,t.tgenabled FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid WHERE c.relnamespace=$1::regnamespace AND NOT t.tgisinternal ORDER BY 1,2",[s])).rows;
 return {history:await history(s),relations,functions,triggers,rows:await Promise.all(["projects","idempotency_keys","audit_logs","plan_preparations","merchant_provider_accounts","provider_plans","payments","subscriptions","purchase_receipts","entitlement_grants"].map(async name=>
  (await h.client.query(`SELECT row_to_json(t)::text AS row FROM ${s}.${name} t ORDER BY 1`)).rows))};
}
function pendingAudit(project:string,environment:string,ref:string){return {id:id(),project_id:project,environment,action:"command.pending",actor_ref:"staff-a",command_ref:ref,resource_ref:id(),correlation_id:id(),outcome:"possible_send"};}
async function assertRejectedUpgrade(s:string,before:Awaited<ReturnType<typeof rollbackSnapshot>>,receipt:PreflightReceipt){
 expect(receipt.errors).toEqual([{code:"23514",message:"unexplained historical plan state"}]);
 expect(receipt.rollback).toBe(true);
 expect(await rollbackSnapshot(s)).toEqual(before);
 expect((await h.client.query("SELECT to_regclass($1) AS rel",[`${s}.plan_bindings`])).rows[0].rel).toBeNull();
 console.info(JSON.stringify({schema:s,preflight:receipt.errors,rollback:receipt.rollback,unchangedHistoryAclCatalogAndRows:true}));
}
for(const scope of ["same","other_env","other_project"] as const)test(`A/M03 upgrade rejects exact global pending reference ${scope} and preserves v6`,async()=>{
 const s="binding_audit_"+scope;await installPreparationSchema(h,s);const f=await seed(s);
 if(scope==="other_project"){
  // Single-project v6 forbids a second project. Inject only the impossible historical FK
  // corruption in the disposable superuser fixture; restore triggers before owner migration.
  await h.client.query("BEGIN");
  try{await h.client.query("SET LOCAL session_replication_role=replica");await insert(h.client,s,"audit_logs",pendingAudit(id(),"test",f.command));await h.client.query("COMMIT");}
  finally{await h.client.query("ROLLBACK");}
  expect((await h.client.query("SHOW session_replication_role")).rows[0].session_replication_role).toBe("origin");
 }else await asRole(h,roles.runtime,c=>insert(c,s,"audit_logs",pendingAudit(f.project,scope==="other_env"?"live":"test",f.command)));
 const before=await rollbackSnapshot(s),receipt:PreflightReceipt={errors:[],rollback:false};
 expect(before.history).toHaveLength(6);expect(before.rows[2]).toHaveLength(1);
 await expect(upgrade(s,10000,receipt)).rejects.toBeDefined();
 await assertRejectedUpgrade(s,before,receipt);
});
test("A/M03 unrelated generic and opaque pending references remain legal through upgrade",async()=>{
 const s="binding_audit_generic";await installPreparationSchema(h,s);const f=await seed(s),generic=id();
 await asRole(h,roles.runtime,async c=>{
  await insert(c,s,"idempotency_keys",{id:generic,project_id:f.project,environment:"live",owner_scope:id(),operation_kind:"generic.test",business_key:id(),hash_version:1,request_hash:"b".repeat(64),state:"pending",resource_id:id()});
  for(const ref of [generic,"not-a-uuid",id()])await insert(c,s,"audit_logs",pendingAudit(f.project,"live",ref));
 });
 const before=await rollbackSnapshot(s);expect(await upgrade(s)).toMatchObject({status:"applied",applied:[{version:7}]});
 const after=await rollbackSnapshot(s);expect(after.rows).toEqual(before.rows);expect(after.history.slice(0,6)).toEqual(before.history);
 await asRole(h,roles.runtime,async c=>{
  await c.query(`UPDATE ${s}.idempotency_keys SET generation=1,attempts=1,lease_owner=$2,last_admitted_at=clock_timestamp(),lease_until=clock_timestamp()+interval '60 seconds' WHERE id=$1`,[f.command,id()]);
  await insert(c,s,"audit_logs",pendingAudit(f.project,"live","arbitrary:other"));
 });
});
test("A/M04 in-flight cross-environment v6 audit insert blocks migration then preflight rejects committed evidence",async()=>{
 const s="binding_audit_race";await installPreparationSchema(h,s);const f=await seed(s);
 const c:Client=await h.connect();await c.query("BEGIN");await c.query(`SET LOCAL ROLE "${roles.runtime}"`);await insert(c,s,"audit_logs",pendingAudit(f.project,"live",f.command));
 const receipt:PreflightReceipt={errors:[],rollback:false};
 // Snapshot from the writer includes the not-yet-committed audit; all other prior
 // catalog and table rows must remain byte-identical after the DDL transaction rolls back.
 const before=await rollbackSnapshot(s);
 const writerAudit=(await c.query(`SELECT row_to_json(t)::text AS row FROM ${s}.audit_logs t ORDER BY 1`)).rows;
 before.rows[2]=writerAudit;
 const migration=upgrade(s,10000,receipt),rejected=expect(migration).rejects.toBeDefined();
 try{
  const deadline=Date.now()+3000;let blocked=false;
  while(Date.now()<deadline){const r=await h.client.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE 'LOCK TABLE %audit_logs%'");if(r.rows[0].n>0){blocked=true;break;}await new Promise(r=>setTimeout(r,15));}
  expect(blocked).toBe(true);await c.query("COMMIT");
 }finally{await c.query("ROLLBACK");await h.close(c);}
 await rejected;await assertRejectedUpgrade(s,before,receipt);
});
test("A/M02 real v6 prepared first and successor and generic command survive upgrade, bind and recover",async()=>{
 const s="binding_prepared_upgrade";await installPreparationSchema(h,s);
 const project=(await h.client.query<{id:string}>(`SELECT id FROM ${s}.projects`)).rows[0]!.id;
 await insertGraph(h.client,s,financialGraph(project));
 const pool=new Pool({connectionString:h.databaseUrl,max:1,options:`-c role=${roles.runtime}`}),removals=trackPoolRemovals(pool);
 const db=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",database:pool,schema:s}));
 const tx=async<T>(work:(t:DatabaseTransaction<DatabaseSchema>)=>Promise<T>)=>{const r=await runTransaction(db,work);if(r.status!=="committed")throw r.error;expect(r.cleanupFailed).toBe(false);return r.value;};
 const scope={projectId:project,environment:"test" as const,ownerScope:id(),operationKind:"generic.test"},checks={authorize:async()=>({scope,actorRef:"staff-a"}),validateReplay:async()=>"available" as const};
 const generic={...scope,keys:{explicit:id()},intent:{terms:{name:"generic"}}},resource=id();
 try{
  const claim=await tx(t=>claimCommand(t,generic,checks));if(claim.kind!=="execute")throw Error("expected generic execute");
  await tx(t=>completeLocalCommand(t,claim.lease,async()=>resource));
  const fixtures=[];
  for(const successor of [false,true]){
   const scope:PlanReservationScope={projectId:project,environment:"test",accountId:id(),provider:"stripe",merchantRef:id(),installationId:"installed",operatorId:"staff-a"};
   await insert(h.client,s,"merchant_provider_accounts",{id:scope.accountId,project_id:project,environment:"test",provider:scope.provider,merchant_ref:scope.merchantRef,verified_at:new Date()});
   const first:PlanReservationApproval={scope,planKey:"pro",approvalRef:"approved",approvalVersion:"v1",expiresAtMs:Date.now()+120000,predecessor:null,
    terms:{planKey:"pro",revision:1,amountMinor:9007199254740993n,currency:"USD",interval:"month",productRevision:"v1",features:["reports","export"]}};
   let x=first;
   if(successor){const p=await tx(t=>persistPlanRevision(t,{projectId:project,environment:"test",accountId:scope.accountId,providerPlanId:id(),...first.terms,features:[...first.terms.features]}));
    x={...first,predecessor:{revisionId:p.id,revision:1},terms:{...first.terms,revision:2}};}
   const context:PlanReservationContext={scope,database:db,authorize:async()=>x},req={planKey:x.planKey,approvalRef:x.approvalRef};
   const r=await reservePlanRevision(context,req);if(r.status!=="reserved")throw Error("expected lease");
   const p=await preparePlanRevision(context,req,r.lease);if(p.status!=="prepared")throw Error("expected preparation");
   fixtures.push({context,req,lease:r.lease,preparationId:p.preparationId});
  }
  const before=await rollbackSnapshot(s);expect(before.rows[3]).toHaveLength(2);
  expect(await upgrade(s)).toMatchObject({status:"applied",applied:[{version:7}]});
  const after=await rollbackSnapshot(s);expect(after.rows).toEqual(before.rows);expect(after.history.slice(0,6)).toEqual(before.history);
  expect(after.relations.filter(r=>before.relations.some(a=>a.relname===r.relname))).toEqual(before.relations);
  expect(await tx(t=>claimCommand(t,generic,checks))).toMatchObject({kind:"replay",result:{resourceId:resource,outcome:"applied"}});
  for(const f of fixtures){
   expect(await bindPlanRevision(f.context,f.req,f.lease,f.preparationId)).toEqual({status:"bound",preparationId:f.preparationId,dispatch:"disabled"});
   expect((await loadBoundPlanRevision({scope:f.context.scope,database:db,authorizeRecovery:async()=>true},f.lease.commandId)).status).toBe("bound");
  }
  const bound=await rollbackSnapshot(s);expect(bound.rows[3]).toEqual(before.rows[3]);expect(bound.rows.slice(4)).toEqual(before.rows.slice(4));
  console.info(JSON.stringify({preparedRevisions:2,genericReplay:true,unchangedPriorRowsAndAcl:true,v7:after.history[6]}));
 }finally{await closeSuiteResources({label:"migration-prepared",database:db,pool,removals});}
});
