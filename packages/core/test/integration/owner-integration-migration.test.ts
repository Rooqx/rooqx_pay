import { afterAll,beforeAll,expect,test } from "vitest";
import { startPostgres,type PostgresHarness } from "./postgres";
import { ownerPool,provision,roles,asRole } from "./owner-integration-fixtures";
import { createMigrationAuthority,runMigrations } from "../../src/infra/database/migrations/runner";
import { installationMigrations } from "../../src/infra/database/migrations/004_privacy_storage";
import { installationMigrations as throughV2 } from "../../src/infra/database/migrations/002_recovery_backlog";
import { installationMigrations as throughV3 } from "../../src/infra/database/migrations/003_capacity_indexes";
import { generateUuidV7 } from "../../src/infra/database/uuid";

let h:PostgresHarness;
beforeAll(async()=>{h=await startPostgres();await provision(h);});
afterAll(async()=>{await h?.stop();});
const history=async(schema:string)=>(await h.client.query(`SELECT version,checksum FROM ${schema}.rqxp_schema_migrations ORDER BY version`)).rows;
for(const version of [2,3]) test(`populated v${version} upgrade preserves checksums, rolls back and retries, no legacy privilege`,async()=>{
  const schema="owner_upgrade_"+version;
  const pool=ownerPool(h),p2=ownerPool(h);
  const authority=createMigrationAuthority({pool,schema,expectedOwner:roles.owner});
  const second=createMigrationAuthority({pool:p2,schema,expectedOwner:roles.owner});
  const holder=await h.connect();
  try {
    await runMigrations({authority,migrations:(version===2?throughV2:throughV3)(roles)});
    const original=await history(schema);
    const project=(await h.client.query(`SELECT id FROM ${schema}.projects`)).rows[0]!.id;
    const id=generateUuidV7();
    await h.client.query(`INSERT INTO ${schema}.admin_sessions(id,project_id,environment,session_digest,authenticated_at,expires_at)
      VALUES($1,$2,'test',decode('abcd','hex'),now()-interval '2 days',now()-interval '1 day')`,[id,project]);
    // Lock the legacy function's referenced table (v2 index path locks login_attempts).
    await holder.query("BEGIN");
    await holder.query(`LOCK TABLE ${schema}.${version===2?"login_attempts":"projects"} IN ACCESS EXCLUSIVE MODE`);
    await expect(runMigrations({authority,migrations:installationMigrations(roles),lockTimeoutMs:250,statementTimeoutMs:5000})).rejects.toBeDefined();
    await holder.query("ROLLBACK");
    expect(await history(schema)).toEqual(original);
    expect((await h.client.query("SELECT to_regclass($1) AS name",[schema+".privacy_scopes"])).rows[0]!.name).toBeNull();
    await h.client.query(`GRANT DELETE ON TABLE ${schema}.admin_sessions TO ${roles.cleanup}`);
    await expect(runMigrations({authority,migrations:installationMigrations(roles)})).rejects.toBeDefined();
    expect(await history(schema)).toEqual(original);
    await h.client.query(`REVOKE DELETE ON TABLE ${schema}.admin_sessions FROM ${roles.cleanup}`);
    const [one,two]=await Promise.all([
      runMigrations({authority,migrations:installationMigrations(roles)}),
      runMigrations({authority:second,migrations:installationMigrations(roles)})
    ]);
    expect(one.status).toBe("applied");expect(two.status).toBe("applied");
    if(one.status!=="applied"||two.status!=="applied")throw Error("upgrade not committed");
    expect(one.applied.length+two.applied.length).toBe(4-version);
    expect((await history(schema)).slice(0,version)).toEqual(original);
    expect((await history(schema)).map(r=>r.version)).toEqual([1,2,3,4]);
    expect(await runMigrations({authority,migrations:installationMigrations(roles)})).toMatchObject({status:"applied",applied:[]});
    await asRole(h,roles.cleanup,async c=>{
      await expect(c.query(`SELECT ${schema}.cleanup_expired()`)).rejects.toMatchObject({code:"42501"});
      await expect(c.query(`DELETE FROM ${schema}.admin_sessions`)).rejects.toMatchObject({code:"42501"});
    });
    await asRole(h,roles.runtime,async c=>{
      await expect(c.query(`INSERT INTO ${schema}.privacy_scopes(project_id,environment,installation_id) VALUES($1,'test','fake')`,[project])).rejects.toMatchObject({code:"42501"});
    });
    expect((await h.client.query(`SELECT id FROM ${schema}.admin_sessions`)).rows).toEqual([{id}]);
    // Even accidental EXECUTE privilege must not make runtime a cleanup caller.
    await h.client.query(`GRANT EXECUTE ON FUNCTION ${schema}.privacy_cleanup_one(uuid,text,text,uuid,uuid,bigint,uuid) TO ${roles.runtime}`);
    await asRole(h,roles.runtime,async c=>expect(c.query(`SELECT ${schema}.privacy_cleanup_one($1,'test','fake',$2,$3,1,$4)`,[project,id,id,id])).rejects.toMatchObject({code:"42501"}));
    await h.client.query(`REVOKE EXECUTE ON FUNCTION ${schema}.privacy_cleanup_one(uuid,text,text,uuid,uuid,bigint,uuid) FROM ${roles.runtime}`);
    console.info({version,previousChecksumsPreserved:true,competingInstallers:2,rollback:true,retired:true});
  }finally{
    await holder.query("ROLLBACK");await h.close(holder);
    await authority.close();await second.close();await pool.end();await p2.end();
  }
});
