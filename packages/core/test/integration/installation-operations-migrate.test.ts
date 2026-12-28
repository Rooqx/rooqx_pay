import { afterAll,beforeAll,describe,expect,it,vi } from "vitest";
import { Pool, type PoolClient } from "pg";
import { setTimeout as delay } from "node:timers/promises";
import { doctorInstallation,migrateInstallation } from "@rooqx-pay/core/operations";
import { startPostgres,type PostgresHarness } from "./postgres";
import { createMigrationAuthority,runMigrations,deriveMigrationLockKey } from "../../src/infra/database/migrations/runner";
import { installationMigrations } from "../../src/infra/database/migrations/007_plan_bindings";
const roles={owner:"ops_owner",runtime:"ops_runtime",credentialWorker:"ops_worker",reporting:"ops_report",cleanup:"ops_cleanup",reportingEnvironment:"test" as const};
const password="SYNTHETIC_ONLY_0365";
let h:PostgresHarness;
let databaseName:string;
function url(role:string){const u=new URL(h.databaseUrl);u.username=role;u.password=password;return u.toString();}
const target=(schema:string)=>({databaseName,schema,roles});
const install=(schema:string)=>migrateInstallation({target:target(schema),ownerConnectionUrl:url(roles.owner)});
const history=async(schema:string)=>(await h.client.query(`SELECT version,name,checksum FROM "${schema}".rqxp_schema_migrations ORDER BY version`)).rows;
/** Include immutable timestamps and complete direct privilege snapshots, not merely version counts. */
async function replaySnapshot(schema:string){
  return {
    history:(await h.client.query(`SELECT version,name,checksum,applied_at::text FROM "${schema}".rqxp_schema_migrations ORDER BY version`)).rows,
    schemaAcl:(await h.client.query("SELECT nspacl::text FROM pg_namespace WHERE nspname=$1",[schema])).rows,
    defaultAcl:(await h.client.query("SELECT defaclnamespace,defaclobjtype,defaclacl::text FROM pg_default_acl WHERE defaclrole=$1::regrole ORDER BY defaclnamespace,defaclobjtype",[roles.owner])).rows,
    objects:(await h.client.query("SELECT relname,relacl::text FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 ORDER BY relname",[schema])).rows
  };
}
const cleanReplay={status:"applied",appliedCount:0,alreadyAppliedCount:7,cleanupFailed:false};
const policyRejection={status:"failed",reason:"runner_rejected"};
beforeAll(async()=>{
  h=await startPostgres();
  databaseName=(await h.client.query<{db:string}>("SELECT current_database() AS db")).rows[0]!.db;
  for(const role of [roles.owner,roles.runtime,roles.credentialWorker,roles.reporting,roles.cleanup])
    await h.client.query(`CREATE ROLE "${role}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
  await h.client.query(`GRANT CREATE ON DATABASE "${databaseName}" TO "${roles.owner}"`);
});
afterAll(async()=>{await h?.stop();});
describe("dedicated owner installer on PostgreSQL",()=>{
  it("serializes installers, installs exactly once, replays unchanged and keeps runtime restricted",async()=>{
    const schema="ops_race";
    const results=await Promise.all([install(schema),install(schema)]);
    expect(results.every(r=>r.status==="applied")).toBe(true);
    expect(results.map(r=>r.status==="applied"?r.appliedCount:-1).sort()).toEqual([0,7]);
    const before=await history(schema);expect(before).toHaveLength(7);
    expect(await install(schema)).toEqual({status:"applied",appliedCount:0,alreadyAppliedCount:7,cleanupFailed:false});
    expect(await history(schema)).toEqual(before);
    expect((await h.client.query(`SELECT count(*)::int AS n FROM "${schema}".projects`)).rows[0]?.n).toBe(1);
    const check=await doctorInstallation({target:target(schema),runtimeConnectionUrl:url(roles.runtime)});
    expect(check.checks.map(c=>c.status)).toEqual(["pass","pass","pass","pass","unavailable"]);
    expect((await h.client.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename = ANY($1::text[])",[[roles.owner,roles.runtime]])).rows[0]?.n).toBe(0);
  });
  it("upgrades the installed historical prefix without altering old checksums",async()=>{
    const schema="ops_upgrade";
    const a=createMigrationAuthority({connectionUrl:url(roles.owner),schema,expectedOwner:roles.owner});
    try {expect((await runMigrations({authority:a,migrations:installationMigrations(roles).slice(0,2)})).status).toBe("applied");}
    finally{await a.close();}
    const before=await history(schema);expect(before).toHaveLength(2);
    expect(await install(schema)).toEqual({status:"applied",appliedCount:5,alreadyAppliedCount:2,cleanupFailed:false});
    expect((await history(schema)).slice(0,2)).toEqual(before);
  });
  it("refuses drift and gaps, wrong database or restricted login, and leaves rejected schemas untouched",async()=>{
    const schema="ops_drift";expect((await install(schema)).status).toBe("applied");
    await h.client.query(`UPDATE "${schema}".rqxp_schema_migrations SET checksum=repeat('e',64) WHERE version=2`);
    const before=await history(schema);
    expect((await install(schema)).status).not.toBe("applied");expect(await history(schema)).toEqual(before);
    await h.client.query(`DELETE FROM "${schema}".rqxp_schema_migrations WHERE version=3`);
    const gap=await history(schema);expect((await install(schema)).status).not.toBe("applied");expect(await history(schema)).toEqual(gap);
    expect((await migrateInstallation({target:{...target("ops_bad"),databaseName:"other"},ownerConnectionUrl:url(roles.owner)})).status).toBe("failed");
    expect((await migrateInstallation({target:target("ops_bad"),ownerConnectionUrl:url(roles.runtime)})).status).toBe("failed");
    expect((await migrateInstallation({target:{...target("ops_bad"),roles:{...roles,cleanup:"missing_ops_role"}},ownerConnectionUrl:url(roles.owner)})).status).toBe("failed");
    expect((await h.client.query("SELECT nspname FROM pg_namespace WHERE nspname='ops_bad'")).rows).toHaveLength(0);
  });
  it("controlled lost COMMIT acknowledgement and close failure preserve genuine committed history",async()=>{
    const marker="SYNTHETIC_DRIVER_FAULT_091";
    const originalConnect=Pool.prototype.connect as (this:Pool)=>Promise<PoolClient>;
    let intercepted=0;
    const spy=vi.spyOn(Pool.prototype,"connect").mockImplementation((async function(this:Pool){
      const raw=await originalConnect.call(this);
      const original=raw.query;
      raw.query=(async (...args:unknown[])=>{
        const result=await Reflect.apply(original,raw,args);
        const config=args[0];
        if(typeof config==="object"&&config!==null&&"text" in config&&config.text==="COMMIT"){
          intercepted++;
          throw Object.assign(Error(marker),{code:"ECONNRESET"});
        }
        return result;
      }) as typeof raw.query;
      return raw;
    }) as typeof Pool.prototype.connect);
    let unknown;
    try{unknown=await install("ops_lost_ack");}finally{spy.mockRestore();}
    expect(intercepted).toBe(1);
    expect(unknown).toEqual({status:"outcome_unknown",reason:"commit_unconfirmed"});
    expect(JSON.stringify(unknown)).not.toContain(marker);
    expect(await history("ops_lost_ack")).toHaveLength(7);
    expect(await install("ops_lost_ack")).toEqual({status:"applied",appliedCount:0,alreadyAppliedCount:7,cleanupFailed:false});
    const originalEnd=Pool.prototype.end as (this:Pool)=>Promise<void>;
    const closing=vi.spyOn(Pool.prototype,"end").mockImplementation((async function(this:Pool){
      await originalEnd.call(this);throw Error(marker);
    }) as typeof Pool.prototype.end);
    let applied;
    try{applied=await install("ops_close_fault");}finally{closing.mockRestore();}
    expect(applied).toEqual({status:"applied",appliedCount:7,alreadyAppliedCount:0,cleanupFailed:true});
    expect(JSON.stringify(applied)).not.toContain(marker);
    expect(await history("ops_close_fault")).toHaveLength(7);
    expect((await h.client.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename=$1",[roles.owner])).rows[0]?.n).toBe(0);
  });
  it("rejects CREATE and grantable USAGE drift for every restricted role on an up-to-date installation",async()=>{
    const schema="ops_replay_permissions";
    expect(await install(schema)).toEqual({status:"applied",appliedCount:7,alreadyAppliedCount:0,cleanupFailed:false});
    expect(await install(schema)).toEqual(cleanReplay);
    const initial=await replaySnapshot(schema);
    for(const role of [roles.runtime,roles.credentialWorker,roles.reporting,roles.cleanup]){
      await h.client.query(`GRANT CREATE ON SCHEMA "${schema}" TO "${role}"`);
      try{
        const unsafe=await replaySnapshot(schema);
        expect(await install(schema)).toEqual(policyRejection);
        expect(await replaySnapshot(schema)).toEqual(unsafe);
      }finally{await h.client.query(`REVOKE CREATE ON SCHEMA "${schema}" FROM "${role}"`);}
      expect(await install(schema)).toEqual(cleanReplay);
      await h.client.query(`GRANT USAGE ON SCHEMA "${schema}" TO "${role}" WITH GRANT OPTION`);
      try{
        const unsafe=await replaySnapshot(schema);
        expect(await install(schema)).toEqual(policyRejection);
        expect(await replaySnapshot(schema)).toEqual(unsafe);
      }finally{await h.client.query(`REVOKE GRANT OPTION FOR USAGE ON SCHEMA "${schema}" FROM "${role}"`);}
      expect((await h.client.query("SELECT has_schema_privilege($1,$2,'USAGE') AS allowed",[role,schema])).rows[0]?.allowed).toBe(true);
      expect(await install(schema)).toEqual(cleanReplay);
    }
    expect((await replaySnapshot(schema)).history).toEqual(initial.history);
    expect((await h.client.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename=$1",[roles.owner])).rows[0]?.n).toBe(0);
  });
  it("rejects custom owner default ACL on replay and succeeds after only the fixture excess is restored",async()=>{
    const schema="ops_replay_defaults";
    expect((await install(schema)).status).toBe("applied");
    const initial=await replaySnapshot(schema);
    await h.client.query(`ALTER DEFAULT PRIVILEGES FOR ROLE "${roles.owner}" GRANT SELECT ON TABLES TO "${roles.reporting}"`);
    try{
      const unsafe=await replaySnapshot(schema);
      expect(unsafe.defaultAcl).not.toEqual(initial.defaultAcl);
      expect(await install(schema)).toEqual(policyRejection);
      expect(await replaySnapshot(schema)).toEqual(unsafe);
    }finally{await h.client.query(`ALTER DEFAULT PRIVILEGES FOR ROLE "${roles.owner}" REVOKE SELECT ON TABLES FROM "${roles.reporting}"`);}
    expect(await install(schema)).toEqual(cleanReplay);
    expect(await replaySnapshot(schema)).toEqual(initial);
  });
  it("checks the committed role posture only after acquiring the installation advisory lock",async()=>{
    const schema="ops_replay_wait";
    expect((await install(schema)).status).toBe("applied");
    const initial=await replaySnapshot(schema);
    const observer=await h.connect();
    const lock=deriveMigrationLockKey(databaseName,schema);
    let pending:ReturnType<typeof install>|undefined;
    let committed=false;
    await h.client.query("BEGIN");
    try{
      await h.client.query("SELECT pg_advisory_xact_lock($1::bigint)",[String(lock)]);
      pending=install(schema);
      const deadline=Date.now()+8000;
      let waiting=false;
      while(Date.now()<deadline){
        const state=await observer.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename=$1 AND wait_event_type='Lock' AND wait_event='advisory'",[roles.owner]);
        if(state.rows[0]?.n===1){waiting=true;break;}
        await delay(25);
      }
      expect(waiting).toBe(true);
      // This forbidden grant commits in the same transaction that releases the held lock.
      await h.client.query(`GRANT CREATE ON SCHEMA "${schema}" TO "${roles.cleanup}"`);
      const unsafe=await replaySnapshot(schema);
      await h.client.query("COMMIT");committed=true;
      expect(await pending).toEqual(policyRejection);
      expect(await replaySnapshot(schema)).toEqual(unsafe);
    }finally{
      if(!committed)await h.client.query("ROLLBACK");
      try{if(pending)await pending;}
      finally{
        try{if(committed)await h.client.query(`REVOKE CREATE ON SCHEMA "${schema}" FROM "${roles.cleanup}"`);}
        finally{await h.close(observer);}
      }
    }
    expect(await install(schema)).toEqual(cleanReplay);
    expect((await replaySnapshot(schema)).history).toEqual(initial.history);
    expect((await h.client.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename=$1",[roles.owner])).rows[0]?.n).toBe(0);
  });
  it("requires the internal installation mapping to match an explicitly bound authority owner",async()=>{
    const schema="ops_wrong_mapping";
    for(const expectedOwner of [undefined,roles.runtime]){
      const authority=createMigrationAuthority({connectionUrl:url(roles.owner),schema,expectedOwner});
      try{
        await expect(runMigrations({authority,migrations:installationMigrations(roles),installationRoles:roles})).rejects.toMatchObject({code:"VALIDATION_ERROR"});
      }finally{await authority.close();}
    }
    expect((await h.client.query("SELECT nspname FROM pg_namespace WHERE nspname=$1",[schema])).rows).toHaveLength(0);
  });
  it("held advisory lock fails after bounded timeout without bootstrap DDL",async()=>{
    const schema="ops_lock";
    const lock=deriveMigrationLockKey(databaseName,schema);
    await h.client.query("BEGIN");
    try {
      await h.client.query("SELECT pg_advisory_xact_lock($1::bigint)",[String(lock)]);
      const started=Date.now(),result=await install(schema);
      expect(result.status).not.toBe("applied");expect(Date.now()-started).toBeGreaterThanOrEqual(9000);
      expect(Date.now()-started).toBeLessThan(30000);
      expect((await h.client.query("SELECT nspname FROM pg_namespace WHERE nspname=$1",[schema])).rows).toHaveLength(0);
    }finally{await h.client.query("ROLLBACK");}
  });
});
