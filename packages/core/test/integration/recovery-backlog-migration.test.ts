import { afterEach, beforeEach, expect, test } from "vitest";
import { createInitialMigration } from "../../src/infra/database/migrations/001_init";
import { createBacklogMigration, installationMigrations } from "../../src/infra/database/migrations/002_recovery_backlog";
import { defineMigration } from "../../src/infra/database/migrations/history";
import { createMigrationAuthority, runMigrations } from "../../src/infra/database/migrations/runner";
import { generateUuidV7 } from "../../src/infra/database/uuid";
import { asRole, install, insert, ownerPool, provision, roles } from "./initial-schema-fixtures";
import { startPostgres, type PostgresHarness } from "./postgres";

let h:PostgresHarness;
beforeEach(async()=>{h=await startPostgres();await provision(h);});
afterEach(async()=>{await h?.stop();});
test("Owner F4 v1 upgrade is additive, atomic, repeatable and restricted",async()=>{
  await install(h,"rooqx_pay",true);
  const project=(await h.client.query<{id:string}>("select id from rooqx_pay.projects")).rows[0]!.id;
  const row=generateUuidV7(), other=generateUuidV7(), resource=generateUuidV7();
  for(const [id,environment,job_key] of [[row,"test","repair:sweep"],[other,"live","repair:sweep"],[resource,"test","resource:synthetic"]])
    await insert(h.client,"rooqx_pay","job_leases",{id,project_id:project,environment,job_key});
  const original=(await h.client.query("select version,name,checksum from rooqx_pay.rqxp_schema_migrations")).rows;
  expect(original[0]).toMatchObject({version:1,checksum:createInitialMigration(roles).checksum});
  const pool=ownerPool(h),authority=createMigrationAuthority({pool,expectedOwner:roles.owner});
  try{
    const poison=defineMigration({version:3,name:"003_rollback_probe",steps:["SELECT 1/0"]});
    await expect(runMigrations({authority,migrations:[...installationMigrations(roles),poison]})).rejects.toBeDefined();
    expect((await h.client.query("select version,name,checksum from rooqx_pay.rqxp_schema_migrations")).rows).toEqual(original);
    expect((await h.client.query("select column_name from information_schema.columns where table_schema='rooqx_pay' and table_name='job_leases' and column_name like 'backlog_%'")).rows).toHaveLength(0);
    const upgrade=await runMigrations({authority,migrations:installationMigrations(roles)});
    expect(upgrade.status).toBe("applied");
    if(upgrade.status!=="applied")throw Error("upgrade failed");
    expect(upgrade.applied.map(x=>[x.version,x.checksum])).toEqual([[2,createBacklogMigration(roles).checksum]]);
    expect(upgrade.alreadyApplied.map(x=>x.checksum)).toEqual([createInitialMigration(roles).checksum]);
    const repeat=await runMigrations({authority,migrations:installationMigrations(roles)});
    expect(repeat).toMatchObject({status:"applied",applied:[]});
  }finally{await authority.close();await pool.end();}
  const samples=()=>h.client.query("select id,backlog_measured_at,backlog_oldest_due_at,backlog_remaining from rooqx_pay.job_leases order by id");
  expect((await samples()).rows.every(x=>x.backlog_measured_at===null && x.backlog_remaining===null && x.backlog_oldest_due_at===null)).toBe(true);
  await asRole(h,roles.runtime,async c=>{
    await c.query("update rooqx_pay.job_leases set backlog_measured_at=clock_timestamp(),backlog_remaining=0 where id=$1",[row]);
    await c.query("update rooqx_pay.job_leases set backlog_measured_at=clock_timestamp(),backlog_oldest_due_at=clock_timestamp()-interval '1 minute',backlog_remaining=7 where id=$1",[other]);
    for(const [id,set] of [[row,"backlog_remaining=-1"],[row,"backlog_oldest_due_at=clock_timestamp()"],[row,"backlog_measured_at=NULL"],[resource,"backlog_measured_at=clock_timestamp(),backlog_remaining=0"]])
      await expect(c.query(`update rooqx_pay.job_leases set ${set} where id=$1`,[id])).rejects.toMatchObject({code:"23514"});
    await expect(c.query("update rooqx_pay.job_leases set environment='live' where id=$1",[row])).rejects.toMatchObject({code:"42501"});
    await expect(c.query("delete from rooqx_pay.job_leases where id=$1",[row])).rejects.toMatchObject({code:"42501"});
  });
  for(const role of [roles.credentialWorker,roles.reporting,roles.cleanup]) await asRole(h,role,async c=>{
    await expect(c.query("select backlog_remaining from rooqx_pay.job_leases")).rejects.toMatchObject({code:"42501"});
    await expect(c.query("update rooqx_pay.job_leases set backlog_remaining=0")).rejects.toMatchObject({code:"42501"});
  });
  const measured=(await samples()).rows;
  expect(measured.find(x=>x.id===row)).toMatchObject({backlog_remaining:"0",backlog_oldest_due_at:null});
  expect(measured.find(x=>x.id===other)).toMatchObject({backlog_remaining:"7",backlog_oldest_due_at:expect.any(Date)});
  expect(measured.find(x=>x.id===resource)).toMatchObject({backlog_remaining:null,backlog_measured_at:null});
},30000);
