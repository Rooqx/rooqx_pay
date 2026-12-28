import { afterAll,beforeAll,describe,expect,it } from "vitest";
import { doctorInstallation } from "@rooqx-pay/core/operations";
import { Client } from "pg";
import { randomUUID } from "node:crypto";
import { querySweep,mapSweepRows,SWEEP_JOB,type SweepRequest } from "../../src/infra/database/sweep-evidence";
import { generateUuidV7 } from "../../src/infra/database/uuid";
import { startPostgres,type PostgresHarness } from "./postgres";
import { createMigrationAuthority,runMigrations } from "../../src/infra/database/migrations/runner";
import { installationMigrations } from "../../src/infra/database/migrations/007_plan_bindings";
import { installationMigrations as throughV5 } from "../../src/infra/database/migrations/005_trial_conversion_authority";
const roles={owner:"diag_owner",runtime:"diag_runtime",credentialWorker:"diag_worker",reporting:"diag_report",cleanup:"diag_cleanup",reportingEnvironment:"test" as const};
const schema="diag_install";
const password="synthetic_fixture_install_001";
let h:PostgresHarness;
let target:{databaseName:string;schema:string;roles:typeof roles};
function url(role:string){const u=new URL(h.databaseUrl);u.username=role;u.password=password;return u.toString();}
async function install(){
  const a=createMigrationAuthority({connectionUrl:url(roles.owner),schema,expectedOwner:roles.owner});
  try{expect((await runMigrations({authority:a,migrations:installationMigrations(roles)})).status).toBe("applied");}finally{await a.close();}
}
async function check(){return (await doctorInstallation({target,runtimeConnectionUrl:url(roles.runtime)})).checks;}
beforeAll(async()=>{
  h=await startPostgres();
  const db=(await h.client.query<{db:string}>("SELECT current_database() AS db")).rows[0]!.db;
  target={databaseName:db,schema,roles};
  for(const role of [roles.owner,roles.runtime,roles.credentialWorker,roles.reporting,roles.cleanup])
    await h.client.query(`CREATE ROLE "${role}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
  await h.client.query(`GRANT CREATE ON DATABASE "${db}" TO "${roles.owner}"`);
  await install();
});
afterAll(async()=>{await h?.stop();});
describe("installed doctor on actual PostgreSQL",()=>{
  it("reports restricted role, correct schema and unavailable history; checks do not change schema/data/grants",async()=>{
    const snapshot=async()=>({
      history:(await h.client.query(`SELECT version,name,checksum,applied_at FROM "${schema}".rqxp_schema_migrations ORDER BY version`)).rows,
      schema:(await h.client.query("SELECT nspowner,nspacl::text FROM pg_namespace WHERE nspname=$1",[schema])).rows,
      relations:(await h.client.query("SELECT c.relname,c.relowner,c.relacl::text FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 ORDER BY c.relname",[schema])).rows,
      seed:(await h.client.query(`SELECT id,slug FROM "${schema}".projects`)).rows
    });
    const before=await snapshot();
    expect((await check()).map(c=>c.status)).toEqual(["pass","pass","pass","pass","unavailable"]);
    expect(await snapshot()).toEqual(before);
    expect((await h.client.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename=$1",[roles.runtime])).rows[0]?.n).toBe(0);
  });
  it("checks readable exact history and fails on stale/damaged history without correcting it",async()=>{
    await h.client.query(`GRANT SELECT ON "${schema}".rqxp_schema_migrations TO "${roles.runtime}"`);
    try{
      expect((await check()).map(c=>c.status)).toEqual(["pass","pass","pass","pass","pass"]);
      await h.client.query(`UPDATE "${schema}".rqxp_schema_migrations SET checksum=repeat('a',64) WHERE version=5`);
      expect((await check())[4]).toMatchObject({status:"fail",reason:"history_mismatch"});
      await h.client.query(`UPDATE "${schema}".rqxp_schema_migrations SET checksum=$1 WHERE version=5`,[installationMigrations(roles)[4]!.checksum]);
      await h.client.query(`DELETE FROM "${schema}".rqxp_schema_migrations WHERE version=5`);
      expect((await check())[4]?.status).toBe("fail");
      const v=installationMigrations(roles)[4]!;
      await h.client.query(`INSERT INTO "${schema}".rqxp_schema_migrations(version,name,checksum) VALUES($1,$2,$3)`,[v.version,v.name,v.checksum]);
    }finally{await h.client.query(`REVOKE SELECT ON "${schema}".rqxp_schema_migrations FROM "${roles.runtime}"`);}
  });
  it("denies schema creation, history write, memberships, missing objects and a wrong role",async()=>{
    await h.client.query(`GRANT CREATE ON SCHEMA "${schema}" TO "${roles.runtime}"`);
    try{expect((await check())[3]?.status).toBe("fail");}finally{await h.client.query(`REVOKE CREATE ON SCHEMA "${schema}" FROM "${roles.runtime}"`);}
    await h.client.query(`GRANT UPDATE(checksum) ON "${schema}".rqxp_schema_migrations TO "${roles.runtime}"`);
    try{expect((await check())[3]?.status).toBe("fail");}finally{await h.client.query(`REVOKE UPDATE(checksum) ON "${schema}".rqxp_schema_migrations FROM "${roles.runtime}"`);}
    await h.client.query(`GRANT "${roles.owner}" TO "${roles.runtime}"`);
    try{expect((await check())[1]?.status).toBe("fail");}finally{await h.client.query(`REVOKE "${roles.owner}" FROM "${roles.runtime}"`);}
    await h.client.query(`ALTER TABLE "${schema}".audit_logs RENAME TO audit_logs_hidden`);
    try{expect((await check())[3]?.reason).toBe("objects_missing");}finally{await h.client.query(`ALTER TABLE "${schema}".audit_logs_hidden RENAME TO audit_logs`);}
    const wrong=await doctorInstallation({target,runtimeConnectionUrl:url(roles.owner)});
    expect(wrong.checks[0]?.reason).toBe("invalid_configuration");
    const missing=await doctorInstallation({target:{...target,schema:"missing_install"},runtimeConnectionUrl:url(roles.runtime)});
    expect(missing.checks[2]?.reason).toBe("schema_missing");
  });
});

it("detects missing or tampered v6 inventory and denies stale v5 history without owner fallback",async()=>{
  const stale="diag_v5";
  const authority=createMigrationAuthority({connectionUrl:url(roles.owner),schema:stale,expectedOwner:roles.owner});
  try{expect((await runMigrations({authority,migrations:throughV5(roles)})).status).toBe("applied");}
  finally{await authority.close();}
  const old=await doctorInstallation({target:{...target,schema:stale},runtimeConnectionUrl:url(roles.runtime)});
  expect(old.checks[3]).toMatchObject({status:"fail",reason:"objects_missing"});
  await h.client.query(`ALTER TABLE "${schema}".plan_preparations RENAME TO plan_preparations_hidden`);
  try{expect((await check())[3]).toMatchObject({status:"fail",reason:"objects_missing"});}
  finally{await h.client.query(`ALTER TABLE "${schema}".plan_preparations_hidden RENAME TO plan_preparations`);}
  await h.client.query(`ALTER TABLE "${schema}".plan_preparations DISABLE TRIGGER protect_history`);
  try{expect((await check())[3]).toMatchObject({status:"fail",reason:"permissions_mismatch"});}
  finally{await h.client.query(`ALTER TABLE "${schema}".plan_preparations ENABLE TRIGGER protect_history`);}
  for(const role of [roles.reporting,"PUBLIC"]){
    await h.client.query(`GRANT SELECT ON "${schema}".plan_preparations TO ${role}`);
    try{expect((await check())[3]).toMatchObject({status:"fail",reason:"permissions_mismatch"});}
    finally{await h.client.query(`REVOKE SELECT ON "${schema}".plan_preparations FROM ${role}`);}
  }
  expect((await check())[3]).toMatchObject({status:"pass"});
});
it("detects missing, unguarded or overprivileged v7 binding inventory",async()=>{
  await h.client.query(`ALTER TABLE "${schema}".plan_bindings RENAME TO plan_bindings_hidden`);
  try{expect((await check())[3]).toMatchObject({status:"fail",reason:"objects_missing"});}
  finally{await h.client.query(`ALTER TABLE "${schema}".plan_bindings_hidden RENAME TO plan_bindings`);}
  await h.client.query(`ALTER TABLE "${schema}".idempotency_keys DISABLE TRIGGER plan_command_final`);
  try{expect((await check())[3]).toMatchObject({status:"fail",reason:"permissions_mismatch"});}
  finally{await h.client.query(`ALTER TABLE "${schema}".idempotency_keys ENABLE TRIGGER plan_command_final`);}
  await h.client.query(`GRANT SELECT ON "${schema}".plan_bindings TO PUBLIC`);
  try{expect((await check())[3]).toMatchObject({status:"fail",reason:"permissions_mismatch"});}
  finally{await h.client.query(`REVOKE SELECT ON "${schema}".plan_bindings FROM PUBLIC`);}
  expect((await check())[3]).toMatchObject({status:"pass"});
});

it("actual runtime TCP connection cannot qualify the private-socket sweep diagnostic",async()=>{
  const project=(await h.client.query<{id:string}>(`SELECT id FROM "${schema}".projects`)).rows[0]!.id;
  const scope={installationId:"fixture",projectId:project,environment:"test" as const,databaseName:target.databaseName,
    schema,runtimeRole:roles.runtime,databaseBinding:"fixture-tcp-not-qualified"};
  const witness={databaseName:scope.databaseName,schema,runtimeRole:scope.runtimeRole,databaseBinding:scope.databaseBinding};
  const request:SweepRequest={scope,job:SWEEP_JOB,nonce:randomUUID(),authorityVersion:1,policyVersion:1,restoreEpoch:1,
    readinessNonce:generateUuidV7(),lineageFloorUs:"0",mode:"repeatable-read-read-only",budgetUs:"15000000",deadlineMonotonicUs:"16000000"};
  const conn=new Client({connectionString:url(roles.runtime),connectionTimeoutMillis:5000,
    statement_timeout:5000,query_timeout:7000});
  await conn.connect();
  try{
    expect((await conn.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")).command).toBe("BEGIN");
    expect((await conn.query("SET LOCAL search_path = pg_catalog")).command).toBe("SET");
    const sql=querySweep(request,witness);
    const observed=await conn.query(sql.text,[...sql.values]);
    expect(observed.rows).toHaveLength(1);
    expect(observed.rows[0]).toMatchObject({local_transport:false,identity_admitted:false,present:false});
    expect(mapSweepRows(observed.rows,request,witness)).toBeNull();
  }finally{
    try{expect((await conn.query("ROLLBACK")).command).toBe("ROLLBACK");}finally{await conn.end();}
  }
  expect((await h.client.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename=$1",[roles.runtime])).rows[0]?.n).toBe(0);
});
