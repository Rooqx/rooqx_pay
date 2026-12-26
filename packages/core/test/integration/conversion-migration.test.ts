import { afterAll, beforeAll, expect, test } from "vitest";
import { startPostgres, type PostgresHarness } from "./postgres";
import { asRole, financialGraph, insert, insertGraph, installConversionSchema, ownerPool, provision, roles, type Row, type SqlClient } from "./owner-integration-fixtures";
import { createMigrationAuthority, runMigrations } from "../../src/infra/database/migrations/runner";
import { createInitialMigration } from "../../src/infra/database/migrations/001_init";
import { installationMigrations as throughV2 } from "../../src/infra/database/migrations/002_recovery_backlog";
import { installationMigrations as throughV3 } from "../../src/infra/database/migrations/003_capacity_indexes";
import { installationMigrations as throughV4 } from "../../src/infra/database/migrations/004_privacy_storage";
import { installationMigrations } from "../../src/infra/database/migrations/005_trial_conversion_authority";
import type { PgPoolLike, PgQueryConfig } from "../../src/infra/database/client";
import { generateUuidV7 as id } from "../../src/infra/database/uuid";

let h: PostgresHarness;
const schema = "conversion_fresh";
const table = "provider_transactions";
const authorityColumns = ["conversion_trial_claim_id","conversion_command_id","conversion_remote_customer_id","conversion_authorized_at",
  "conversion_trial_end","conversion_policy","conversion_capture_by","conversion_activation_ceiling"];
const aliasColumns = ["conversion_remote_subscription_id","conversion_first_invoice_id"];
const history = async (s: string) => (await h.client.query(`SELECT version,checksum FROM ${s}.rqxp_schema_migrations ORDER BY version`)).rows;
const project = async (s: string) => (await h.client.query(`SELECT id FROM ${s}.projects`)).rows[0]!.id as string;
const get = (g: ReturnType<typeof financialGraph>, t: string) => g.rows.find(([name])=>name===t)![1];
const upgrade = async (s: string, version: number) => {
  const pool=ownerPool(h), authority=createMigrationAuthority({pool,schema:s,expectedOwner:roles.owner});
  try {
    const defs = [[createInitialMigration(roles)],throughV2(roles),throughV3(roles),throughV4(roles),installationMigrations(roles)][version-1]!;
    return await runMigrations({authority,migrations:defs});
  } finally { await authority.close(); await pool.end(); }
};

beforeAll(async () => { h=await startPostgres(); await provision(h); await installConversionSchema(h,schema); });
afterAll(async () => { await h?.stop(); });

/** New independent synthetic checkout + command, using the same permanent claim. */
async function candidate(c: SqlClient, s: string, graph: ReturnType<typeof financialGraph>): Promise<Row> {
  const base=get(graph,table);
  const scope={project_id:base.project_id,environment:base.environment};
  const order=id(), revision=id(), session=id(), command=id(), ref=id();
  await insert(c,s,"orders",{...scope,id:order,customer_id:base.customer_id,external_ref:ref});
  await insert(c,s,"order_revisions",{...scope,id:revision,customer_id:base.customer_id,order_id:order,amount_minor:"100",currency:"USD",revision:1,mode:"subscription",terms:"{}",terms_hash:ref});
  await insert(c,s,"checkout_sessions",{...scope,id:session,customer_id:base.customer_id,order_id:order,revision_id:revision,expires_at:"2027-01-01T00:00:00Z",state:"open"});
  await insert(c,s,"idempotency_keys",{...scope,id:command,owner_scope:String(base.customer_id),operation_kind:"trial.convert",business_key:ref,hash_version:1,request_hash:ref,state:"claimed"});
  return {...scope,id:id(),customer_id:base.customer_id,account_id:base.account_id,order_id:order,revision_id:revision,session_id:session,
    plan_key:base.plan_key,plan_revision_id:base.plan_revision_id,reference:ref,request_hash:ref,request_key:ref,credential_version:1,state:"prepared",
    conversion_trial_claim_id:get(graph,"trial_claims").id,conversion_command_id:command,conversion_remote_customer_id:"9007199254740993",
    conversion_authorized_at:"2026-12-31T23:59:59.999998Z",conversion_trial_end:"2027-01-01T00:00:00Z",
    conversion_policy:"bounded_preexpiry_v1",conversion_capture_by:"2027-01-01T00:15:00Z",conversion_activation_ceiling:"2027-01-04T00:15:00Z"};
}

test("fresh v1–v5 catalog and actual restricted roles", async () => {
  expect((await history(schema)).map(r=>r.version)).toEqual([1,2,3,4,5]);
  expect((await history(schema)).map(r=>r.checksum)).toEqual(installationMigrations(roles).map(m=>m.checksum));
  const cols=(await h.client.query(`SELECT column_name,is_nullable,column_default FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2 AND column_name LIKE 'conversion_%' ORDER BY column_name`,[schema,table])).rows;
  expect(cols.map(r=>r.column_name)).toEqual([...authorityColumns,...aliasColumns].sort());
  expect(cols.every(r=>r.is_nullable==="YES" && r.column_default===null)).toBe(true);
  const constraints=(await h.client.query(`SELECT conname, convalidated FROM pg_constraint WHERE conrelid=$1::regclass AND conname LIKE 'conversion_%'`,[`${schema}.${table}`])).rows;
  expect(constraints.map(r=>r.conname).sort()).toEqual(["conversion_authority_complete","conversion_claim_scope_fk","conversion_command_scope_fk","conversion_customer_scope_fk"]);
  expect(constraints.every(r=>r.convalidated)).toBe(true);
  const indexes=(await h.client.query(`SELECT c.relname,i.indisvalid,i.indisunique,pg_get_indexdef(i.indexrelid) AS definition FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE i.indrelid=$1::regclass AND c.relname LIKE 'conversion_%'`,[`${schema}.${table}`])).rows;
  expect(indexes).toHaveLength(6); expect(indexes.every(r=>r.indisvalid)).toBe(true); expect(indexes.filter(r=>r.indisunique)).toHaveLength(5);
  for (const col of ["order_id","session_id","conversion_command_id"]) {
    expect(indexes.find(r=>r.relname===`conversion_unique_${col}`)!.definition)
      .toContain(`(project_id, environment, ${col}) WHERE (conversion_trial_claim_id IS NOT NULL)`);
  }
  for (const col of aliasColumns) expect(indexes.find(r=>r.relname===`conversion_unique_${col}`)!.definition)
    .toContain(`(project_id, environment, account_id, ${col}) WHERE (${col} IS NOT NULL)`);
  const graph=financialGraph(await project(schema));
  await asRole(h,roles.owner,c=>insertGraph(c,schema,graph));
  await asRole(h,roles.runtime,async c=>{
    const a=await candidate(c,schema,graph);
    await insert(c,schema,table,a);
    const q=`${schema}.${table}`;
    for (const col of authorityColumns) await expect(c.query(`UPDATE ${q} SET ${col}=${col} WHERE id=$1`,[a.id])).rejects.toMatchObject({code:"42501"});
    await c.query(`UPDATE ${q} SET conversion_remote_subscription_id='sub_1',conversion_first_invoice_id='inv_1' WHERE id=$1`,[a.id]);
    await expect(c.query(`DELETE FROM ${q} WHERE id=$1`,[a.id])).rejects.toMatchObject({code:"42501"});
    await expect(c.query(`TRUNCATE ${q}`)).rejects.toMatchObject({code:"42501"});
    await expect(c.query(`ALTER TABLE ${q} DISABLE TRIGGER protect_conversion_authority`)).rejects.toMatchObject({code:"42501"});
    await expect(c.query(`SELECT * FROM ${schema}.encrypted_secrets`)).rejects.toMatchObject({code:"42501"});
    await expect(c.query(`DELETE FROM ${schema}.trial_claims WHERE id=$1`,[a.conversion_trial_claim_id])).rejects.toMatchObject({code:"42501"});
    await expect(c.query(`DELETE FROM ${schema}.idempotency_keys WHERE id=$1`,[a.conversion_command_id])).rejects.toMatchObject({code:"42501"});
  });
  for (const role of [roles.credentialWorker,roles.reporting,roles.cleanup]) await asRole(h,role,async c=>{
    await expect(c.query(`SELECT conversion_policy FROM ${schema}.${table}`)).rejects.toMatchObject({code:"42501"});
    await expect(c.query(`UPDATE ${schema}.${table} SET conversion_first_invoice_id='x'`)).rejects.toMatchObject({code:"42501"});
    await expect(c.query(`INSERT INTO ${schema}.${table} DEFAULT VALUES`)).rejects.toMatchObject({code:"42501"});
  });
  for (const role of [roles.runtime,roles.credentialWorker,roles.reporting,roles.cleanup]) {
    const r=await h.client.query("SELECT has_function_privilege($1,$2,'EXECUTE') AS f,has_schema_privilege($1,$3,'CREATE') AS a",[role,`${schema}.protect_conversion_authority()`,schema]);
    expect(r.rows[0]).toEqual({f:false,a:false});
  }
});

for (const version of [1,2,3,4]) test(`populated v${version} upgrade preserves rows and historical checksums`, async ()=>{
  const s=`conversion_upgrade_${version}`;
  await upgrade(s,version);
  const g=financialGraph(await project(s));
  await asRole(h,roles.owner,c=>insertGraph(c,s,g));
  const before=(await h.client.query(`SELECT to_jsonb(t) AS row FROM ${s}.${table} t`)).rows;
  const previous=await history(s);
  await upgrade(s,5);
  expect((await history(s)).slice(0,version)).toEqual(previous);
  expect((await h.client.query(`SELECT to_jsonb(t)-$1::text[] AS row FROM ${s}.${table} t`,[[...authorityColumns,...aliasColumns]])).rows).toEqual(before);
  expect((await h.client.query(`SELECT count(*)::int AS n FROM ${s}.${table} WHERE ${[...authorityColumns,...aliasColumns].map(k=>`${k} IS NOT NULL`).join(" OR ")}`)).rows[0]!.n).toBe(0);
  expect(await upgrade(s,5)).toMatchObject({status:"applied",applied:[]});
  await asRole(h,roles.runtime,async c=>{ const a=await candidate(c,s,g); await insert(c,s,table,a); });
});

test("v5 DDL rollback after earlier key creation, then drift denial and identical retry",async()=>{
  const s="conversion_rollback"; await upgrade(s,4);
  const g=financialGraph(await project(s)); await asRole(h,roles.owner,c=>insertGraph(c,s,g));
  const before=await history(s), holder=await h.connect(), pool=ownerPool(h);
  const authority=createMigrationAuthority({pool,schema:s,expectedOwner:roles.owner});
  const absent=async()=>{
    expect(await history(s)).toEqual(before);
    expect((await h.client.query(`SELECT to_regclass($1) AS k,to_regprocedure($2) AS f`,[`${s}.conversion_claim_scope_key`,`${s}.protect_conversion_authority()`])).rows[0]).toEqual({k:null,f:null});
    expect((await h.client.query("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2 AND column_name LIKE 'conversion_%'",[s,table])).rows[0]!.n).toBe(0);
  };
  try {
    await holder.query("BEGIN"); await holder.query(`LOCK TABLE ${s}.customer_provider_links IN ACCESS EXCLUSIVE MODE`);
    await expect(runMigrations({authority,migrations:installationMigrations(roles),lockTimeoutMs:250,statementTimeoutMs:5000})).rejects.toBeDefined();
    await holder.query("ROLLBACK"); await absent();
    // A late index-name collision fails after the column and FK DDL; rollback
    // must also restore the earlier keys and leave the pre-existing object intact.
    await h.client.query(`CREATE TABLE ${s}.conversion_unique_order_id (sentinel integer)`);
    await expect(runMigrations({authority,migrations:installationMigrations(roles)})).rejects.toBeDefined();
    await absent();
    expect((await h.client.query("SELECT to_regclass($1) IS NOT NULL AS present",[`${s}.conversion_unique_order_id`])).rows[0]!.present).toBe(true);
    await h.client.query(`DROP TABLE ${s}.conversion_unique_order_id`);
    await h.client.query(`GRANT SELECT ON ${s}.${table} TO ${roles.cleanup}`);
    await expect(runMigrations({authority,migrations:installationMigrations(roles)})).rejects.toBeDefined();
    await absent();
    await h.client.query(`REVOKE SELECT ON ${s}.${table} FROM ${roles.cleanup}`);
    await h.client.query(`GRANT DELETE ON ${s}.${table} TO ${roles.runtime}`);
    await expect(runMigrations({authority,migrations:installationMigrations(roles)})).rejects.toBeDefined();
    await absent();
    await h.client.query(`REVOKE DELETE ON ${s}.${table} FROM ${roles.runtime}`);
    await h.client.query(`GRANT SELECT ON ${s}.${table} TO PUBLIC`);
    await expect(runMigrations({authority,migrations:installationMigrations(roles)})).rejects.toBeDefined();
    await absent();
    await h.client.query(`REVOKE SELECT ON ${s}.${table} FROM PUBLIC`);
    expect(await runMigrations({authority,migrations:installationMigrations(roles)})).toMatchObject({status:"applied"});
    expect((await history(s)).slice(0,4)).toEqual(before);
    expect((await h.client.query(`SELECT id,conversion_trial_claim_id FROM ${s}.${table}`)).rows).toEqual([{id:g.attempt,conversion_trial_claim_id:null}]);
  } finally { await holder.query("ROLLBACK"); await h.close(holder); await authority.close(); await pool.end(); }
});

test("v5 committed migration with lost acknowledgement reconciles from fresh owner connection", async()=>{
  const s="conversion_lost_ack"; await upgrade(s,4);
  const g=financialGraph(await project(s)); await asRole(h,roles.owner,c=>insertGraph(c,s,g));
  const before=await history(s), pool=ownerPool(h);
  let lost=0;
  const fault: PgPoolLike = {query:()=>{throw Error("pinned connection required");},async connect(){
    const c=await pool.connect();
    return {async query<T>(config:PgQueryConfig) {
      const r=await c.query({text:config.text,values:[...(config.values??[])],...(config.types===undefined?{}:{types:config.types})});
      if (config.text==="COMMIT") { lost++; throw Object.assign(Error("synthetic lost commit acknowledgement"),{code:"ECONNRESET"}); }
      return {command:r.command,rows:r.rows as T[],rowCount:r.rowCount};
    },release:error=>c.release(error)};
  }};
  const authority=createMigrationAuthority({pool:fault,schema:s,expectedOwner:roles.owner});
  try {
    expect(await runMigrations({authority,migrations:installationMigrations(roles)})).toMatchObject({status:"outcome_unknown"});
    expect(lost).toBe(1);
  } finally { await authority.close(); await pool.end(); }
  expect((await history(s)).slice(0,4)).toEqual(before);
  expect((await history(s))[4]).toMatchObject({version:5,checksum:installationMigrations(roles)[4]!.checksum});
  expect(await upgrade(s,5)).toMatchObject({status:"applied",applied:[]});
  expect((await h.client.query(`SELECT id,conversion_trial_claim_id FROM ${s}.${table}`)).rows).toEqual([{id:g.attempt,conversion_trial_claim_id:null}]);
  await asRole(h,roles.runtime,async c=>{
    const a=await candidate(c,s,g); await insert(c,s,table,a);
    await expect(c.query(`UPDATE ${s}.${table} SET conversion_policy=NULL WHERE id=$1`,[a.id])).rejects.toMatchObject({code:"42501"});
  });
});

test("all-or-none, finite exact timing, checkout-only and cross-scope relational denial", async()=>{
  const g=financialGraph(await project(schema)), other=financialGraph(await project(schema)), live=financialGraph(await project(schema),"live");
  await asRole(h,roles.owner,async c=>{ for (const graph of [g,other,live]) await insertGraph(c,schema,graph); });
  await asRole(h,roles.runtime,async c=>{
    const a=await candidate(c,schema,g), b=await candidate(c,schema,other), l=await candidate(c,schema,live);
    const failure=async(change:Row,code="23514")=>expect(insert(c,schema,table,{...a,...change})).rejects.toMatchObject({code});
    for (const col of authorityColumns) await failure({[col]:null});
    for (const change of [
      {conversion_authorized_at:a.conversion_trial_end},{conversion_authorized_at:"-infinity"},
      {conversion_trial_end:"infinity"},{conversion_capture_by:"2027-01-01T00:15:00.000001Z"},
      {conversion_activation_ceiling:"2027-01-04T00:15:00.000001Z"},{conversion_policy:"strict_terminal_v1"},
      {sent_at:a.conversion_trial_end,state:"sending"},{sent_at:"2026-12-31T23:59:59.999997Z",state:"sending"},
      {state:"sending"},{session_id:null},{occurrence_id:g.occurrence},
      {plan_key:null,plan_revision_id:null},{credential_version:null},{request_key:null},{request_key:""},
      {conversion_remote_customer_id:""},{conversion_remote_customer_id:"x".repeat(513)},
      {conversion_first_invoice_id:"invoice"},{conversion_remote_subscription_id:"\n"}
    ]) await failure(change);
    for (const change of [
      {conversion_trial_claim_id:b.conversion_trial_claim_id},{conversion_trial_claim_id:l.conversion_trial_claim_id},
      {conversion_command_id:l.conversion_command_id},{conversion_remote_customer_id:"unrelated"},
      {account_id:other.account},{plan_revision_id:other.plan},{session_id:b.session_id},{order_id:b.order_id},
      {credential_version:99},{customer_id:other.customer},{environment:"live"}
    ]) await failure(change,"23503");
    const legacy={...a}; for(const col of authorityColumns) delete legacy[col];
    await expect(insert(c,schema,table,{...legacy,conversion_first_invoice_id:"x"})).rejects.toMatchObject({code:"23514"});
    await insert(c,schema,table,{...a,sent_at:"2026-12-31T23:59:59.999999Z",state:"sending"});
  });
});

test("one authority per order/session/command across terminal attempts, two distinct candidates, immutable scope and bind-once aliases", async()=>{
  const g=financialGraph(await project(schema));
  await asRole(h,roles.owner,c=>insertGraph(c,schema,g));
  const a=await asRole(h,roles.runtime,c=>candidate(c,schema,g)), b=await asRole(h,roles.runtime,c=>candidate(c,schema,g));
  const q=`${schema}.${table}`;
  await asRole(h,roles.runtime,async c=>{
    await insert(c,schema,table,{...a,sent_at:a.conversion_authorized_at,state:"succeeded"});
    await insert(c,schema,table,b);
    const distinct={id:id(),reference:id(),request_key:id()};
    const third=await candidate(c,schema,g);
    await expect(insert(c,schema,table,{...a,...distinct,conversion_command_id:third.conversion_command_id})).rejects.toMatchObject({code:"23505"});
    // Different command and session for the same order still cannot create a second conversion.
    const session=id();
    await insert(c,schema,"checkout_sessions",{id:session,project_id:a.project_id,environment:a.environment,customer_id:a.customer_id,order_id:a.order_id,revision_id:a.revision_id,expires_at:"2027-01-01T00:00:00Z",state:"open"});
    await expect(insert(c,schema,table,{...a,...distinct,session_id:session,conversion_command_id:third.conversion_command_id})).rejects.toMatchObject({code:"23505"});
    await expect(insert(c,schema,table,{...third,conversion_command_id:a.conversion_command_id})).rejects.toMatchObject({code:"23505"});
    await expect(c.query(`UPDATE ${q} SET conversion_first_invoice_id='inv' WHERE id=$1`,[a.id])).rejects.toMatchObject({code:"23514"});
    await c.query(`UPDATE ${q} SET conversion_remote_subscription_id='sub',conversion_first_invoice_id='inv' WHERE id=$1`,[a.id]);
    await c.query(`UPDATE ${q} SET conversion_remote_subscription_id='sub',conversion_first_invoice_id='inv' WHERE id=$1`,[a.id]);
    for(const col of aliasColumns) {
      await expect(c.query(`UPDATE ${q} SET ${col}=NULL WHERE id=$1`,[a.id])).rejects.toMatchObject({code:"23514"});
      await expect(c.query(`UPDATE ${q} SET ${col}='changed' WHERE id=$1`,[a.id])).rejects.toMatchObject({code:"23514"});
    }
    await expect(c.query(`UPDATE ${q} SET conversion_remote_subscription_id='sub' WHERE id=$1`,[b.id])).rejects.toMatchObject({code:"23505"});
    await expect(c.query(`UPDATE ${q} SET conversion_remote_subscription_id='sub2',conversion_first_invoice_id='inv' WHERE id=$1`,[b.id])).rejects.toMatchObject({code:"23505"});
    await c.query(`UPDATE ${q} SET conversion_remote_subscription_id='sub2',conversion_first_invoice_id='inv2' WHERE id=$1`,[b.id]);
    await expect(c.query(`UPDATE ${q} SET conversion_remote_subscription_id='legacy' WHERE id=$1`,[g.attempt])).rejects.toMatchObject({code:"23514"});
    expect((await c.query(`SELECT count(*)::int AS n FROM ${q} WHERE conversion_trial_claim_id=$1`,[a.conversion_trial_claim_id])).rows[0]!.n).toBe(2);
  });
  const other=financialGraph(await project(schema));
  await asRole(h,roles.owner,c=>insertGraph(c,schema,other));
  await asRole(h,roles.runtime,async c=>{
    const independent=await candidate(c,schema,other);
    await insert(c,schema,table,independent);
    await c.query(`UPDATE ${q} SET conversion_remote_subscription_id='sub',conversion_first_invoice_id='inv' WHERE id=$1`,[independent.id]);
  });
  // Even a direct owner update cannot retrofit legacy rows or alter a snapshot.
  await asRole(h,roles.owner,async c=>{
    for(const col of authorityColumns) await expect(c.query(`UPDATE ${q} SET ${col}=NULL WHERE id=$1`,[a.id])).rejects.toMatchObject({code:"23514"});
    const retro=await candidate(c,schema,g);
    const legacy={...retro}; for (const col of authorityColumns) delete legacy[col];
    await insert(c,schema,table,legacy);
    await expect(c.query(`UPDATE ${q} SET ${authorityColumns.map((col,i)=>`${col}=$${i+1}`).join(",")} WHERE id=$9`,
      [...authorityColumns.map(col=>retro[col]),retro.id])).rejects.toMatchObject({code:"23514",message:"conversion authority is insert-only"});
    await expect(c.query(`UPDATE ${q} SET request_hash='changed' WHERE id=$1`,[a.id])).rejects.toMatchObject({code:"23514"});
    await expect(c.query(`UPDATE ${q} SET conversion_capture_by=conversion_capture_by+interval '1 microsecond' WHERE id=$1`,[a.id])).rejects.toMatchObject({code:"23514"});
    await expect(c.query(`UPDATE ${q} SET sent_at=sent_at+interval '1 microsecond' WHERE id=$1`,[a.id])).rejects.toMatchObject({code:"23514"});
  });
});
