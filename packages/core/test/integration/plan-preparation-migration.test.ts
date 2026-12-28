import { afterAll, beforeAll, expect, test } from "vitest";
import { startPostgres, type PostgresHarness } from "./postgres";
import { asRole, financialGraph, insert, insertGraph, installConversionSchema, installPreparationSchema, ownerPool,
  provision, roles, type Row } from "./owner-integration-fixtures";
import { createMigrationAuthority, runMigrations } from "../../src/infra/database/migrations/runner";
import { installationMigrations as throughV5 } from "../../src/infra/database/migrations/005_trial_conversion_authority";
import { installationMigrations } from "../../src/infra/database/migrations/006_plan_preparations";
import { generateUuidV7 as id } from "../../src/infra/database/uuid";
import { hashIntent } from "../../src/orchestration/idempotency/intent";

let h:PostgresHarness;
const schema="prep_acl";
const target="plan_preparations";
const history=async(s:string)=>(await h.client.query(`SELECT version,name,checksum,applied_at::text FROM ${s}.rqxp_schema_migrations ORDER BY version`)).rows;
const project=async(s:string)=>(await h.client.query<{id:string}>(`SELECT id FROM ${s}.projects`)).rows[0]!.id;
async function install(s:string,lockTimeoutMs=10000) {
  const pool=ownerPool(h),authority=createMigrationAuthority({pool,schema:s,expectedOwner:roles.owner});
  try{return await runMigrations({authority,migrations:installationMigrations(roles),installationRoles:roles,lockTimeoutMs});}
  finally{await authority.close();await pool.end();}
}
beforeAll(async()=>{h=await startPostgres();await provision(h);await installPreparationSchema(h,schema);});
afterAll(async()=>{await h?.stop();});

async function material(s:string) {
  const project_id=await project(s),account_id=id(), command_id=id(),plan_key=id(),request_hash=hashIntent({terms:{plan_key}});
  await insert(h.client,s,"merchant_provider_accounts",{id:account_id,project_id,environment:"test",provider:"stripe",merchant_ref:id(),verified_at:new Date()});
  await insert(h.client,s,"idempotency_keys",{id:command_id,project_id,environment:"test",owner_scope:account_id,operation_kind:"plan.reserve.v1",
    business_key:id(),hash_version:1,request_hash,state:"claimed"});
  return {id:id(),command_id,project_id,environment:"test",account_id,installation_id:"installed",provider:"stripe",plan_key,revision:1,
    predecessor_id:null,predecessor_revision:null,amount_minor:"9007199254740993",currency:"USD",billing_interval:"month",
    product_revision:JSON.stringify("1"),features:"[]",format_version:1,hash_version:1,request_hash};
}

test("fresh v6 exactly matches immutable v5 prefix; replay leaves names, checksums and timestamps unchanged",async()=>{
  const v5=throughV5(roles),v6=installationMigrations(roles);
  expect(v6.slice(0,5).map(x=>[x.version,x.name,x.checksum])).toEqual(v5.map(x=>[x.version,x.name,x.checksum]));
  const before=await history(schema);
  expect(before.map(r=>[r.version,r.name,r.checksum])).toEqual(v6.map(x=>[x.version,x.name,x.checksum]));
  expect(await install(schema)).toMatchObject({status:"applied",applied:[]});
  expect(await history(schema)).toEqual(before);
});

test("actual runtime insert/select only, worker/reporting/cleanup/PUBLIC excluded, owner mutation trigger",async()=>{
  const r=await material(schema);
  await asRole(h,roles.runtime,async c=>{
    await insert(c,schema,target,r);
    const read=(await c.query(`SELECT amount_minor::text AS amount, product_revision,created_at FROM ${schema}.${target} WHERE id=$1`,[r.id])).rows[0];
    expect(read).toMatchObject({amount:"9007199254740993",product_revision:"1",created_at:expect.any(Date)});
    for(const q of [`UPDATE ${schema}.${target} SET amount_minor=1`,`DELETE FROM ${schema}.${target}`,`TRUNCATE ${schema}.${target}`])
      await expect(c.query(q)).rejects.toMatchObject({code:"42501"});
  });
  await asRole(h,roles.owner,async c=>{
    for(const q of [`UPDATE ${schema}.${target} SET amount_minor=1`,`DELETE FROM ${schema}.${target}`,`TRUNCATE ${schema}.${target}`])
      await expect(c.query(q)).rejects.toMatchObject({code:"P0001"});
  });
  for(const role of [roles.reporting,roles.credentialWorker,roles.cleanup]) await asRole(h,role,async c=>{
    await expect(c.query(`SELECT * FROM ${schema}.${target}`)).rejects.toMatchObject({code:"42501"});
    await expect(insert(c,schema,target,{...r,id:id()})).rejects.toMatchObject({code:"42501"});
  });
  const acl=(await h.client.query(`SELECT a.grantee::regrole::text AS role,a.privilege_type,a.is_grantable
    FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a WHERE c.oid=$1::regclass AND a.grantee<>c.relowner ORDER BY 1,2`,[`${schema}.${target}`])).rows;
  expect(acl).toEqual([{role:roles.runtime,privilege_type:"INSERT",is_grantable:false},{role:roles.runtime,privilege_type:"SELECT",is_grantable:false}]);
  console.info(JSON.stringify({preparationAcl:acl}));
});

test("scoped command, account and exact predecessor constraints and duplicate bindings",async()=>{
  const r=await material(schema);
  const other=await material(schema);
  const insertBad=async(row:Row,code:string)=>asRole(h,roles.runtime,async c=>{await expect(insert(c,schema,target,row)).rejects.toMatchObject({code});});
  await insertBad({...r,command_id:id()},"23503");
  await insertBad({...r,project_id:id()},"23503");
  await insertBad({...r,environment:"live"},"23503");
  await insertBad({...r,account_id:other.account_id},"23503");
  await insertBad({...r,request_hash:"c".repeat(64)},"23503");
  await insertBad({...r,revision:2},"23514");
  await insertBad({...r,predecessor_id:id()},"23514");
  await insertBad({...r,revision:2,predecessor_id:id(),predecessor_revision:1},"23503");
  await insertBad({...r,format_version:2},"23514");
  await insertBad({...r,hash_version:2},"23514");
  await insertBad({...r,product_revision:"1.00000000000000001"},"23514");
  await insertBad({...r,product_revision:"9007199254740993"},"23514");
  const legacy=id();
  await insert(h.client,schema,"provider_plans",{id:legacy,project_id:r.project_id,environment:r.environment,account_id:r.account_id,
    amount_minor:"1",currency:"USD",plan_key:r.plan_key,revision:1,billing_interval:"month",features:"[]",provider_plan_id:id(),terms_hash:id()});
  await insertBad({...r,revision:3,predecessor_id:legacy,predecessor_revision:2},"23503");
  await asRole(h,roles.runtime,c=>insert(c,schema,target,{...r,revision:2,predecessor_id:legacy,predecessor_revision:1}));
  await insertBad({...r,id:id(),revision:2,predecessor_id:legacy,predecessor_revision:1},"23505");
  const duplicate=id();
  await insert(h.client,schema,"idempotency_keys",{id:duplicate,project_id:r.project_id,environment:r.environment,owner_scope:r.account_id,
    operation_kind:"plan.reserve.v1",business_key:id(),hash_version:1,request_hash:r.request_hash,state:"claimed"});
  await insertBad({...r,id:id(),command_id:duplicate,revision:2,predecessor_id:legacy,predecessor_revision:1},"23505");
});

test("populated v5 upgrade preserves historical rows and old table ACLs, checksum, names and timestamp",async()=>{
  const s="prep_upgrade";await installConversionSchema(h,s);
  const g=financialGraph(await project(s));await asRole(h,roles.owner,c=>insertGraph(c,s,g));
  const tables=g.rows.map(([name])=>name).filter((v,i,a)=>a.indexOf(v)===i);
  const state=async()=>{
    const result:unknown[]=[];
    for(const name of tables) result.push((await h.client.query(`SELECT row_to_json(t)::text AS row FROM ${s}.${name} t ORDER BY 1`)).rows);
    return result;
  };
  const oldAcl=async()=>(await h.client.query(`SELECT relname,relacl::text FROM pg_class WHERE relnamespace=$1::regnamespace AND relkind IN ('r','v') AND relname<>'plan_preparations' ORDER BY relname`,[s])).rows;
  const before=await state(),acl=await oldAcl(),prev=await history(s);
  expect(await install(s)).toMatchObject({status:"applied",applied:[{version:6}]});
  expect((await history(s)).slice(0,5)).toEqual(prev);
  expect(await state()).toEqual(before);const afterAcl=await oldAcl();expect(afterAcl).toEqual(acl);
  const full=await history(s);expect(await install(s)).toMatchObject({status:"applied",applied:[]});expect(await history(s)).toEqual(full);
  console.info(JSON.stringify({v5History:prev,v6History:full,priorTableAclUnchanged:true,priorTableAclBefore:acl,priorTableAclAfter:afterAcl}));
});

test("v6 lock failure after first ALTER rolls back all DDL and history; exact retry completes",async()=>{
  const s="prep_rollback";await installConversionSchema(h,s);
  const before=await history(s);const holder=await h.connect();
  try {
    await holder.query("BEGIN");
    await holder.query(`LOCK TABLE ${s}.provider_plans IN ACCESS EXCLUSIVE MODE`);
    await expect(install(s,250)).rejects.toBeDefined();
    expect(await history(s)).toEqual(before);
    expect((await h.client.query("SELECT to_regclass($1) AS a,to_regclass($2) AS b,to_regclass($3) AS c",
      [`${s}.preparation_command_scope_key`,`${s}.preparation_predecessor_scope_key`,`${s}.plan_preparations`])).rows[0]).toEqual({a:null,b:null,c:null});
  }finally{await holder.query("ROLLBACK");await h.close(holder);}
  expect(await install(s)).toMatchObject({status:"applied",applied:[{version:6}]});
  expect((await history(s)).slice(0,5)).toEqual(before);
});
