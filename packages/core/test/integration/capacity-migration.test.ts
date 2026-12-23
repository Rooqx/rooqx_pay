import { afterAll, beforeAll, expect, test } from "vitest";
import { startPostgres, type PostgresHarness } from "./postgres";
import { install, ownerPool, provision, roles, asRole } from "./initial-schema-fixtures";
import { createMigrationAuthority, runMigrations } from "../../src/infra/database/migrations/runner";
import { installationMigrations, createCapacityMigration } from "../../src/infra/database/migrations/003_capacity_indexes";
import { installationMigrations as throughV2 } from "../../src/infra/database/migrations/002_recovery_backlog";

let h:PostgresHarness;
beforeAll(async()=>{h=await startPostgres();await provision(h);});
afterAll(async()=>{await h?.stop();});
const indexes=["rqxp_refund_due","rqxp_status_rate"];
const installed=async(schema:string)=>(await h.client.query<{indexname:string}>(`SELECT indexname FROM pg_indexes WHERE schemaname=$1 AND indexname=ANY($2::text[]) ORDER BY indexname`,[schema,indexes])).rows.map(r=>r.indexname);
const history=async(schema:string)=>(await h.client.query(`SELECT version,checksum FROM ${schema}.rqxp_schema_migrations ORDER BY version`)).rows;

test("F33 fresh installer includes only the measured scoped indexes",async()=>{
  const schema="capacity_fresh";
  const pool=ownerPool(h),authority=createMigrationAuthority({pool,schema,expectedOwner:roles.owner});
  try {
    const result=await runMigrations({authority,migrations:installationMigrations(roles)});
    expect(result.status).toBe("applied");
    expect(await installed(schema)).toEqual(indexes.slice().sort());
    expect((await history(schema)).map(r=>r.version)).toEqual([1,2,3]);
  } finally {await authority.close();await pool.end();}
});

test("F33 v2 upgrade rolls back every index on a table lock timeout and safely retries",async()=>{
  const schema="capacity_upgrade";
  // The existing fixture explicitly installs the historical v2 sequence.
  await install(h,schema);
  const original=await history(schema);
  expect(original.map(r=>r.version)).toEqual([1,2]);
  expect(await installed(schema)).toEqual([]);
  const pool=ownerPool(h),authority=createMigrationAuthority({pool,schema,expectedOwner:roles.owner});
  const holder=await h.connect();
  try {
    await holder.query("BEGIN");
    // The second index waits after the first DDL step; rollback must remove both.
    await holder.query(`LOCK TABLE ${schema}.login_attempts IN ACCESS EXCLUSIVE MODE`);
    await expect(runMigrations({authority,migrations:installationMigrations(roles),lockTimeoutMs:250,statementTimeoutMs:5000})).rejects.toBeDefined();
    await holder.query("ROLLBACK");
    expect(await installed(schema)).toEqual([]);
    expect(await history(schema)).toEqual(original);
    const retry=await runMigrations({authority,migrations:installationMigrations(roles)});
    expect(retry.status).toBe("applied");
    if(retry.status!=="applied")throw Error("Expected committed upgrade");
    expect(retry.applied.map(r=>[r.version,r.checksum])).toEqual([[3,createCapacityMigration(roles).checksum]]);
    expect(retry.alreadyApplied.map(r=>r.checksum)).toEqual(throughV2(roles).map(r=>r.checksum));
    expect(await installed(schema)).toEqual(indexes.slice().sort());
    expect((await history(schema)).slice(0,2)).toEqual(original);
    const repeat=await runMigrations({authority,migrations:installationMigrations(roles)});
    expect(repeat).toMatchObject({status:"applied",applied:[]});
    await asRole(h,roles.runtime,async c=>{
      await expect(c.query(`DROP INDEX ${schema}.rqxp_refund_due`)).rejects.toMatchObject({code:"42501"});
    });
  } finally {
    await holder.query("ROLLBACK");await h.close(holder);
    await authority.close();await pool.end();
  }
});
