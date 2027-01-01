import { sql } from "kysely";
import { readFileSync } from "node:fs";
import { Pool } from "pg";
import { afterEach, beforeEach, expect, test } from "vitest";
import { parseConfig } from "../../src/foundation/config";
import { createDatabaseClientFromConfig } from "../../src/infra/database/client";
import type { DatabaseSchema } from "../../src/infra/database/schema";
import { generateUuidV7 as id } from "../../src/infra/database/uuid";
import { acquireLease, withFence, type RepairDb } from "../../src/orchestration/reconciliation/leases";
import { runRepair, type RepairProcessor, type WorkContext } from "../../src/orchestration/reconciliation/runner";
import { createCleanupProcessor } from "../../src/orchestration/reconciliation/cleanup";
import { postgresCleanupStore } from "../../src/orchestration/reconciliation/cleanup-postgres";
import { createRightsService, type PaymentFact } from "../../src/orchestration/privacy/service";
import { postgresSuppressionJournal, restoreContactSuppressions } from "../../src/orchestration/privacy/suppression";
import { startPostgres, type PostgresHarness } from "./postgres";
import { financialGraph, insertGraph, install, provision, roles } from "./initial-schema-fixtures";

const schema="privacy_test",journalSchema="privacy_journal",installationId="synthetic-installation";
let h:PostgresHarness,db:RepairDb,journalDb:RepairDb,cleanupDb:RepairDb;
const pools:Pool[]=[];
let projectId:string;
let graph:ReturnType<typeof financialGraph>;
let fixtureCleanup:(()=>Promise<void>)|undefined;
async function disposeFixture() {
  // Consume ownership before awaiting so failed setup and afterEach cannot double-close.
  const cleanup=fixtureCleanup;fixtureCleanup=undefined;
  if(cleanup) await cleanup();
}
async function graphFor(environment:"test"|"live"="test") {
  const future=(await h.client.query<{at:Date}>("SELECT clock_timestamp()+interval '1 day' AS at")).rows[0]!.at;
  return financialGraph(projectId,environment,future);
}
/** Snapshot only the original synthetic graph's operational rows, not unrelated fixture additions. */
async function baseOperationalRows() {
  const result=await h.client.query(`SELECT 'capability' AS kind,id,expires_at FROM ${schema}.checkout_tokens
    WHERE project_id=$1 AND environment='test' AND session_id=$2
    UNION ALL SELECT 'session',id,expires_at FROM ${schema}.admin_sessions
    WHERE project_id=$1 AND environment='test' AND id=$3 ORDER BY kind,id`,
    [projectId,graph.session,graph.rows.find(([table])=>table==="admin_sessions")![1].id]);
  expect(result.rows).toHaveLength(2);
  return result.rows;
}
const subject=()=>({installationId,projectId,environment:"test" as const,customerId:graph.customer});
const metadata=()=>({id:id(),jurisdiction:"NG",dueAt:new Date(Date.now()+86400000),reviewerId:id(),
  copyRefs:[id()],recipientRefs:[id()],exceptionRefs:[id()]});
beforeEach(async()=>{
  h=await startPostgres();
  const owned=h,clients:RepairDb[]=[];
  fixtureCleanup=async()=>{
    const errors:unknown[]=[];
    // Database clients must release their borrowed sessions before ending pools or stopping PG.
    for(const phase of [clients.map(c=>()=>c.close()),pools.splice(0).map(pool=>()=>pool.end()),[()=>owned.stop()]]) {
      const results=await Promise.allSettled(phase.map(close=>Promise.resolve().then(close)));
      for(const r of results) if(r.status==="rejected") errors.push(r.reason);
    }
    if(errors.length) throw new AggregateError(errors,"privacy fixture teardown failed");
  };
  try {
    await provision(h);await install(h,schema);
    projectId=(await h.client.query<{id:string}>(`SELECT id FROM ${schema}.projects`)).rows[0]!.id;
    graph=await graphFor();await insertGraph(h.client,schema,graph);
    await h.client.query(`SET search_path TO ${schema}`);
    await h.client.query(readFileSync(new URL("./privacy-storage.sql",import.meta.url),"utf8"));
    await h.client.query(`INSERT INTO privacy_scopes(project_id,environment,installation_id) VALUES($1,'test',$2),($1,'live',$2)`,[projectId,installationId]);
    await h.client.query(`CREATE SCHEMA ${journalSchema}; SET search_path TO ${journalSchema}`);
    await h.client.query(readFileSync(new URL("./privacy-journal.sql",import.meta.url),"utf8"));
    await h.client.query(`INSERT INTO privacy_journal_scopes VALUES($1,$2,'test'),($1,$2,'live')`,[installationId,projectId]);
    await h.client.query(`CREATE ROLE privacy_journal_writer NOLOGIN;
      GRANT USAGE ON SCHEMA ${journalSchema} TO privacy_journal_writer;
      GRANT SELECT ON privacy_journal_scopes TO privacy_journal_writer;
      GRANT SELECT,INSERT ON privacy_suppressions TO privacy_journal_writer;
      SET search_path TO ${schema};
      GRANT SELECT,UPDATE(mutex) ON privacy_scopes TO ${roles.runtime};
      GRANT SELECT,INSERT,UPDATE(outcome,export_facts) ON privacy_requests TO ${roles.runtime};
      GRANT SELECT,INSERT,UPDATE(released_at,released_by) ON privacy_holds TO ${roles.runtime};
      GRANT INSERT ON privacy_corrections TO ${roles.runtime};
      CREATE ROLE privacy_worker NOLOGIN;
      GRANT USAGE ON SCHEMA ${schema} TO privacy_worker;
      GRANT SELECT,UPDATE(mutex) ON privacy_scopes TO privacy_worker;
      GRANT SELECT ON privacy_holds TO privacy_worker;
      GRANT SELECT,INSERT,UPDATE,DELETE ON privacy_retries TO privacy_worker;
      GRANT SELECT,DELETE ON checkout_tokens,admin_sessions,login_attempts,privacy_diagnostics TO privacy_worker;
      GRANT SELECT,UPDATE(safe_response) ON idempotency_keys TO privacy_worker;
      GRANT SELECT,UPDATE(last_error_code) ON job_leases TO privacy_worker;`);
    function client(s:string,role:string) {
      const pool=new Pool({connectionString:h.databaseUrl,max:4,options:`-c role=${role}`});pools.push(pool);
      const result=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",schema:s,database:pool}));
      clients.push(result);return result;
    }
    db=client(schema,roles.runtime);journalDb=client(journalSchema,"privacy_journal_writer");cleanupDb=client(schema,"privacy_worker");
  } catch(setupError) {
    try {await disposeFixture();}
    catch(cleanupError) {throw new AggregateError([setupError,cleanupError],"privacy fixture setup and teardown failed");}
    throw setupError;
  }
});
afterEach(disposeFixture);
test("T30 contact hold, release, restore and scoped export preserve financial evidence",async()=>{
  const s=subject(), actor={...s,requesterId:id(),operatorId:id(),permissions:["access","correct","erase","hold","release"] as const};
  const journal=postgresSuppressionJournal(journalDb);
  let exported:readonly PaymentFact[]=[];
  const service=createRightsService(db,installationId,async()=>actor,journal,async(_s,_r,facts)=>{exported=facts;});
  const contact=async()=>(await h.client.query(`SELECT contact_ciphertext,scrubbed_at FROM ${schema}.customers WHERE id=$1`,[s.customerId])).rows[0]!;
  await service.correctContact(s,metadata(),Buffer.from("synthetic-contact-canary"));
  const snapshot=await contact();
  await service.access(s,metadata());
  expect(exported).toEqual([{id:graph.payment,amount_minor:"9007199254740993",currency:"USD",status:"pending",refund_status:"none",dispute_status:"none"}]);
  expect(JSON.stringify(exported)).not.toContain("synthetic-contact-canary");
  await expect(service.eraseContact({...s,customerId:graph.otherCustomer},metadata())).rejects.toThrow();
  await service.appendCorrection(s,metadata(),graph.payment,id());
  const hold=metadata();
  await service.holdContact(s,hold,id(),new Date(Date.now()+86400000));
  expect(await service.eraseContact(s,metadata())).toBe("held");
  expect(await contact()).toEqual(snapshot);
  await expect(restoreContactSuppressions(db,journal,s,new AbortController().signal)).rejects.toThrow();
  await service.releaseContact(s,metadata(),hold.id);
  expect(await contact()).toMatchObject({contact_ciphertext:null,scrubbed_at:expect.any(Date)});
  // Simulate restoring the pre-erasure application row while the independent journal stays current.
  await h.client.query(`UPDATE ${schema}.customers SET contact_ciphertext=$2,scrubbed_at=$3 WHERE id=$1`,
    [s.customerId,snapshot.contact_ciphertext,snapshot.scrubbed_at]);
  await restoreContactSuppressions(db,journal,s,new AbortController().signal);
  expect(await contact()).toMatchObject({contact_ciphertext:null,scrubbed_at:expect.any(Date)});
  await expect(service.correctContact(s,metadata(),Buffer.from("synthetic-replay"))).rejects.toThrow();
  for(const table of ["purchase_receipts","credit_ledger_entries","refunds","adjustment_cases","subscription_events"]) {
    expect((await h.client.query(`SELECT count(*)::int AS n FROM ${schema}.${table}`)).rows[0]!.n).toBe(1);
  }
});
test("bounded fenced cleanup preserves held and deduplication rows, resumes after release",async()=>{
  const scope=subject(), cacheId=id(), diagnosticId=id(), holdId=id();
  const unrelated=await baseOperationalRows();
  // Only this case may introduce eligible cleanup work.
  expect(await postgresCleanupStore(cleanupDb,installationId).backlog(scope,new AbortController().signal)).toEqual({remaining:0,oldestAt:null});
  await h.client.query(`INSERT INTO ${schema}.idempotency_keys(id,project_id,environment,owner_scope,operation_kind,business_key,hash_version,request_hash,state,cache_until,safe_response)
    VALUES($1,$2,'test','synthetic','checkout','privacy',1,'digest','completed',clock_timestamp()-interval '1 day','{"status":"ok"}')`,[cacheId,projectId]);
  await h.client.query(`INSERT INTO ${schema}.privacy_diagnostics(id,project_id,environment,created_at,expires_at,approval_ref,ciphertext)
    VALUES($1,$2,'test',clock_timestamp()-interval '40 days',clock_timestamp()-interval '20 days',$3,$4)`,[diagnosticId,projectId,id(),Buffer.from("synthetic-diagnostic-canary")]);
  await h.client.query(`INSERT INTO ${schema}.privacy_holds(id,project_id,environment,record_kind,record_id,owner_id,reason_ref,review_at)
    VALUES($1,$2,'test','diagnostic',$3,$4,$5,clock_timestamp()+interval '1 day')`,[holdId,projectId,diagnosticId,id(),id()]);
  const lease=(await acquireLease(db,scope,"privacy-cleanup"))!;
  const processor=createCleanupProcessor(postgresCleanupStore(cleanupDb,installationId));
  const context={...scope,job:lease,limit:1,deadline:Date.now()+30000,signal:new AbortController().signal,
    commit:<T>(fn:Parameters<typeof withFence<T>>[2])=>withFence(cleanupDb,[lease],fn)};
  expect(await processor.work(context)).toMatchObject({processed:1,healed:1,error:null});
  expect((await h.client.query(`SELECT safe_response,request_hash FROM ${schema}.idempotency_keys WHERE id=$1`,[cacheId])).rows[0]).toEqual({safe_response:null,request_hash:"digest"});
  expect(await processor.backlog(scope,context.signal)).toMatchObject({remaining:1});
  expect(await processor.work(context)).toMatchObject({processed:0});
  expect((await h.client.query(`SELECT id FROM ${schema}.privacy_diagnostics WHERE id=$1`,[diagnosticId])).rows).toEqual([{id:diagnosticId}]);
  expect(await baseOperationalRows()).toEqual(unrelated);
  await h.client.query(`UPDATE ${schema}.privacy_holds SET released_at=clock_timestamp(),released_by=$2 WHERE id=$1`,[holdId,id()]);
  expect(await processor.work(context)).toMatchObject({processed:1,healed:1});
  expect(await processor.work(context)).toMatchObject({processed:0});
  expect(await processor.backlog(scope,context.signal)).toEqual({remaining:0,oldestAt:null});
  expect((await h.client.query(`SELECT id FROM ${schema}.privacy_diagnostics WHERE id=$1`,[diagnosticId])).rows).toEqual([]);
  expect(await baseOperationalRows()).toEqual(unrelated);
  await h.client.query(`UPDATE ${schema}.job_leases SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1`,[lease.id]);
  expect(await processor.work(context)).toMatchObject({processed:0,error:"partial_failure"});
});

test("concurrent cleanup sees committed hold and leaves unrelated eligible work",async()=>{
  const scope=subject(), held=id(),other=id(),live=id(),holdId=id();
  const unrelated=await baseOperationalRows();
  for(const [key,environment] of [[held,"test"],[other,"test"],[live,"live"]]) {
    await h.client.query(`INSERT INTO ${schema}.admin_sessions(id,project_id,environment,session_digest,authenticated_at,expires_at)
      VALUES($1,$2,$3,$4,clock_timestamp()-interval '2 days',clock_timestamp()-interval '1 day')`,[key,projectId,environment,Buffer.from(key!)]);
  }
  const writer=await h.connect();
  try {
    await writer.query("BEGIN");
    await writer.query(`SELECT 1 FROM ${schema}.privacy_scopes WHERE project_id=$1 AND environment='test' FOR UPDATE`,[projectId]);
    await writer.query(`INSERT INTO ${schema}.privacy_holds(id,project_id,environment,record_kind,record_id,owner_id,reason_ref,review_at)
      VALUES($1,$2,'test','session',$3,$4,$5,clock_timestamp()+interval '1 day')`,[holdId,projectId,held,id(),id()]);
    const lease=(await acquireLease(db,scope,"privacy-concurrent"))!;
    const processor=restrictedCleanup(cleanupDb,createCleanupProcessor(postgresCleanupStore(cleanupDb,installationId)));
    const context={...scope,job:lease,limit:2,deadline:Date.now()+30000,signal:new AbortController().signal,
      commit:()=>{throw Error("ordinary runtime commit must not be used");}};
    const working=processor.work(context);
    // Observe the actual database lock wait instead of relying on a timing guess.
    let waiting=false;
    for(let n=0;n<500&&!waiting;n++) {
      waiting=(await h.client.query(`SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%FROM privacy_scopes%' AND pid<>pg_backend_pid()`)).rows.length>0;
    }
    await writer.query("COMMIT");
    expect(waiting).toBe(true);
    expect(await working).toMatchObject({processed:1,healed:1});
    expect((await h.client.query(`SELECT id FROM ${schema}.admin_sessions WHERE id=ANY($1::uuid[]) ORDER BY id`,[[held,other,live]])).rows.map(r=>r.id)).toEqual([held,live].sort());
    expect(await baseOperationalRows()).toEqual(unrelated);
  } finally {await writer.query("ROLLBACK");await h.close(writer);}
});

test("mutation rollback persists safe retry and unrelated cleanup progresses",async()=>{
  const scope=subject(),first=id(),second=id();
  const unrelated=await baseOperationalRows();
  for(const key of [first,second]) {
    await h.client.query(`INSERT INTO ${schema}.login_attempts(id,project_id,environment,action,ip_hash,created_at)
      VALUES($1,$2,'test','synthetic',$3,'2020-01-01')`,[key,projectId,Buffer.from(key)]);
  }
  const adapter=postgresCleanupStore(cleanupDb,installationId,900000);
  const processor=createCleanupProcessor({...adapter,async apply(tx,s,target){
    const changed=await adapter.apply(tx,s,target);
    if(target.id===first) throw new Error("synthetic-provider-body-canary");
    return changed;
  }});
  const lease=(await acquireLease(db,scope,"privacy-retry"))!;
  const context={...scope,job:lease,limit:2,deadline:Date.now()+30000,signal:new AbortController().signal,
    commit:<T>(fn:Parameters<typeof withFence<T>>[2])=>withFence(cleanupDb,[lease],fn)};
  const work=await processor.work(context);
  expect(work).toMatchObject({processed:2,healed:1,error:"partial_failure"});
  expect(JSON.stringify(work)).not.toContain("synthetic-provider-body-canary");
  expect((await h.client.query(`SELECT id FROM ${schema}.login_attempts WHERE id=ANY($1::uuid[])`,[[first,second]])).rows).toEqual([{id:first}]);
  expect((await h.client.query(`SELECT failures FROM ${schema}.privacy_retries WHERE record_id=$1`,[first])).rows).toEqual([{failures:1}]);
  await h.client.query(`UPDATE ${schema}.privacy_retries SET next_at=clock_timestamp()-interval '1 minute' WHERE record_id=$1`,[first]);
  expect(await createCleanupProcessor(adapter).work(context)).toMatchObject({processed:1,healed:1});
  expect((await h.client.query(`SELECT 1 FROM ${schema}.privacy_retries WHERE record_id=$1`,[first])).rows).toHaveLength(0);
  expect((await h.client.query(`SELECT id FROM ${schema}.login_attempts WHERE id=ANY($1::uuid[])`,[[first,second]])).rows).toEqual([]);
  expect(await baseOperationalRows()).toEqual(unrelated);
  await expect(restoreContactSuppressions(db,postgresSuppressionJournal(journalDb),{...scope,installationId:"forged"},context.signal)).rejects.toThrow();
});

test("C2 lost journal acknowledgment leaves a durable request for an exact retry",async()=>{
  const s={...subject(),customerId:graph.otherCustomer}, r=metadata(), journal=postgresSuppressionJournal(journalDb);
  const actor={...s,requesterId:id(),operatorId:id(),permissions:["erase"] as const};
  const interrupted=createRightsService(db,installationId,async()=>actor,{...journal,async record(x){await journal.record(x);throw Error("synthetic-lost-ack");}},async()=>{});
  await expect(interrupted.eraseContact(s,r)).rejects.not.toThrow("synthetic-lost-ack");
  expect(await journal.contains(s)).toBe(true);
  expect((await h.client.query(`SELECT outcome FROM ${schema}.privacy_requests WHERE id=$1`,[r.id])).rows).toEqual([{outcome:"pending"}]);
  const service=createRightsService(db,installationId,async()=>actor,journal,async()=>{});
  expect(await service.eraseContact(s,r)).toBe("scrubbed");
  expect(await service.eraseContact(s,r)).toBe("scrubbed");
  await expect(service.eraseContact(s,{...r,jurisdiction:"US"})).rejects.toThrow();
});

test("C1 caller mutation during paging cannot change the scope and empty wrong binding fails",async()=>{
  const s={...subject(),environment:"test" as "test"|"live"};
  const journal=postgresSuppressionJournal(journalDb);
  const actor={...s,requesterId:id(),operatorId:id(),permissions:["erase"] as const};
  const service=createRightsService(db,installationId,async()=>actor,journal,async()=>{});
  expect(await service.eraseContact(s,metadata())).toBe("scrubbed");
  expect(await journal.contains(s)).toBe(true);
  await h.client.query(`UPDATE ${schema}.customers SET contact_ciphertext=$1 WHERE id=$2`,[Buffer.from("synthetic-restore"),s.customerId]);
  await restoreContactSuppressions(db,{...journal,async page(scope,after,n){
    const rows=await journal.page(scope,after,n);s.environment="live";return rows;
  }},s,new AbortController().signal);
  expect((await h.client.query(`SELECT contact_ciphertext IS NULL AS cleared FROM ${schema}.customers WHERE id=$1`,[s.customerId])).rows[0].cleared).toBe(true);
  // Valid empty scope succeeds; absent journal binding must not look like an empty journal.
  await restoreContactSuppressions(db,journal,{...s,environment:"live"},new AbortController().signal);
  await h.client.query(`DELETE FROM ${journalSchema}.privacy_journal_scopes WHERE environment='live'`);
  try {await expect(restoreContactSuppressions(db,journal,{...s,environment:"live"},new AbortController().signal)).rejects.toThrow();}
  finally {await h.client.query(`INSERT INTO ${journalSchema}.privacy_journal_scopes VALUES($1,$2,'live')`,[installationId,projectId]);}
  await h.client.query(`UPDATE ${schema}.privacy_scopes SET installation_id='wrong-installation' WHERE environment='live'`);
  try {await expect(restoreContactSuppressions(db,journal,{...s,environment:"live"},new AbortController().signal)).rejects.toThrow();}
  finally {await h.client.query(`UPDATE ${schema}.privacy_scopes SET installation_id=$1 WHERE environment='live'`,[installationId]);}
});

/** Integration proposal: route only cleanup commits through the restricted role, using the exact runner lease. */
function restrictedCleanup(worker:RepairDb,processor:RepairProcessor):RepairProcessor {
  return {
    backlog:(scope,signal)=>processor.backlog(scope,signal),
    work(context) {
      const job={...context.job},signal=context.signal,deadline=context.deadline;
      if(job.projectId!==context.projectId||job.environment!==context.environment)
        return Promise.resolve({processed:0,healed:0,skipped:0,error:"unavailable"});
      return processor.work({...context,job,commit:callback=>withFence(worker,[job],async tx=>{
        if(signal.aborted||Date.now()>=deadline) throw new Error("deadline");
        const result=await callback(tx);
        if(signal.aborted||Date.now()>=deadline) throw new Error("deadline");
        return result;
      })});
    }
  };
}
test("C3 ordinary runtime stays restricted while the shared sweep generation fences cleanup",async()=>{
  const scope=subject(),diagnostic=id();
  const grants=(await h.client.query(`SELECT has_table_privilege($1,$2,'DELETE') AS runtime_delete,
    has_column_privilege('privacy_worker',$3,'generation','UPDATE') AS worker_generation,
    has_column_privilege('privacy_worker',$3,'lease_until','UPDATE') AS worker_expiry`,
    [roles.runtime,`${schema}.checkout_tokens`,`${schema}.job_leases`])).rows[0];
  expect(grants).toEqual({runtime_delete:false,worker_generation:false,worker_expiry:false});
  await h.client.query(`INSERT INTO ${schema}.privacy_diagnostics(id,project_id,environment,created_at,expires_at,approval_ref,ciphertext)
    VALUES($1,$2,'test',now()-interval '2 days',now()-interval '1 day',$3,$4)`,[diagnostic,projectId,id(),Buffer.from("synthetic-diagnostic-canary")]);
  const idle:RepairProcessor={async work(){return {processed:0,healed:0,skipped:0,error:null};},async backlog(){return {remaining:0,oldestAt:null};}};
  const store=postgresCleanupStore(cleanupDb,installationId);
  const processor=createCleanupProcessor(store);
  const sweep=()=>({deadline:Date.now()+30000,requestMs:2000,reserveMs:500});
  expect((await runRepair(db,scope,{inbox:idle,money:idle,subscriptions:idle,hooks:idle,cleanup:processor},sweep())).byClass.cleanup.healed).toBe(0);
  const before=await processor.backlog(scope,new AbortController().signal);
  expect(before.remaining).toBeGreaterThanOrEqual(1);
  const corrected=restrictedCleanup(cleanupDb,processor);
  const result=await runRepair(db,scope,{inbox:idle,money:idle,subscriptions:idle,hooks:idle,cleanup:corrected},sweep());
  expect(result.byClass.cleanup.healed).toBe(1);
  expect(result.remaining).toBe(before.remaining-1);
  expect(await corrected.backlog(scope,new AbortController().signal)).toMatchObject({remaining:before.remaining-1});

  const expiring=id();
  await h.client.query(`INSERT INTO ${schema}.privacy_diagnostics(id,project_id,environment,created_at,expires_at,approval_ref,ciphertext)
    VALUES($1,$2,'test',now()-interval '2 days',now()-interval '1 day',$3,$4)`,[expiring,projectId,id(),Buffer.from("synthetic")]);
  const job=(await acquireLease(db,scope,"privacy-proposal"))!;
  const controller=new AbortController();
  const cancelDuringApply=restrictedCleanup(cleanupDb,createCleanupProcessor({...store,async apply(tx,s,t){
    const changed=await store.apply(tx,s,t);controller.abort();return changed;
  }}));
  const context:WorkContext={...scope,job,limit:1,deadline:Date.now()+30000,signal:controller.signal,
    commit:()=>{throw Error("ordinary commit must not be used");}};
  expect(await cancelDuringApply.work(context)).toMatchObject({healed:0,error:"deadline"});
  expect(await corrected.backlog(scope,new AbortController().signal)).toMatchObject({remaining:before.remaining});
  await h.client.query(`UPDATE ${schema}.job_leases SET lease_until=now()-interval '1 second' WHERE id=$1`,[job.id]);
  const replacement=(await acquireLease(db,scope,"privacy-proposal"))!;
  expect(replacement.generation).not.toBe(job.generation);
  expect(await corrected.work({...context,signal:new AbortController().signal})).toMatchObject({healed:0});
  expect(await corrected.work({...context,job:replacement,signal:new AbortController().signal})).toMatchObject({healed:1});
});

test("C2 pending approval blocks contact correction and readiness before journal publication",async()=>{
  const g=await graphFor();await insertGraph(h.client,schema,g);
  const s={...subject(),customerId:g.customer},r=metadata(),journal=postgresSuppressionJournal(journalDb);
  const actor={...s,requesterId:id(),operatorId:id(),permissions:["erase","correct"] as const};
  const unavailable=createRightsService(db,installationId,async()=>actor,{...journal,async record(){throw Error("synthetic-journal-offline");}},async()=>{});
  await expect(unavailable.eraseContact(s,r)).rejects.toThrow();
  expect(await journal.contains(s)).toBe(false);
  expect((await h.client.query(`SELECT outcome FROM ${schema}.privacy_requests WHERE id=$1`,[r.id])).rows).toEqual([{outcome:"pending"}]);
  const service=createRightsService(db,installationId,async()=>actor,journal,async()=>{});
  await expect(service.correctContact(s,metadata(),Buffer.from("synthetic-replay"))).rejects.toThrow();
  await expect(restoreContactSuppressions(db,journal,s,new AbortController().signal)).rejects.toThrow();
  expect(await service.eraseContact(s,r)).toBe("scrubbed");
  await restoreContactSuppressions(db,journal,s,new AbortController().signal);
});

test("C2 failed protected export recovers the same scoped facts and request identity",async()=>{
  const s=subject(),r=metadata(),journal=postgresSuppressionJournal(journalDb);
  const actor={...s,requesterId:id(),operatorId:id(),permissions:["access"] as const};
  const receipts=new Map<string,string>();
  let calls=0;
  const service=createRightsService(db,installationId,async()=>actor,journal,async(_s,key,facts)=>{
    calls++;const prior=receipts.get(key);const serialized=JSON.stringify(facts);
    if(prior!==undefined) expect(serialized).toBe(prior);
    receipts.set(key,serialized);
    if(calls===1) throw Error("synthetic-private-export-canary");
  });
  await expect(service.access(s,r)).rejects.not.toThrow("synthetic-private-export-canary");
  expect((await h.client.query(`SELECT outcome FROM ${schema}.privacy_requests WHERE id=$1`,[r.id])).rows).toEqual([{outcome:"pending"}]);
  await service.access(s,r);await service.access(s,r);
  expect(calls).toBe(2);expect(receipts.size).toBe(1);
  expect((await h.client.query(`SELECT outcome,export_facts FROM ${schema}.privacy_requests WHERE id=$1`,[r.id])).rows).toEqual([{outcome:"handed_off",export_facts:null}]);
  await expect(service.access(s,{...r,jurisdiction:"US"})).rejects.toThrow();
});

test("T30 separate pre-erasure application snapshot, current holds and journal gate access and dispatch",async()=>{
  const g=await graphFor(),live=await graphFor("live");
  await insertGraph(h.client,schema,g);await insertGraph(h.client,schema,live);
  const s={...subject(),customerId:g.customer},held={...s,customerId:g.otherCustomer};
  const journal=postgresSuppressionJournal(journalDb),snapshot="privacy_snapshot",restored="privacy_restored";
  await h.client.query(`UPDATE ${schema}.customers SET contact_ciphertext=$1 WHERE id=ANY($2::uuid[])`,[Buffer.from("synthetic-snapshot-canary"),[s.customerId,held.customerId]]);
  const tables=(await h.client.query<{tablename:string}>(`SELECT tablename FROM pg_tables WHERE schemaname=$1 ORDER BY tablename`,[schema])).rows.map(r=>r.tablename);
  // Transactional logical snapshot of every application table, not just the customer row.
  async function copySchema(from:string,to:string) {
    const c=await h.connect();
    try {
      await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      await c.query(`CREATE SCHEMA ${to}`);
      for(const table of tables) {
        expect(table).toMatch(/^[a-z_][a-z0-9_]*$/);
        await c.query(`CREATE TABLE ${to}.${table} (LIKE ${from}.${table} INCLUDING ALL)`);
        await c.query(`INSERT INTO ${to}.${table} SELECT * FROM ${from}.${table}`);
      }
      await c.query("COMMIT");
    } finally {await c.query("ROLLBACK");await h.close(c);}
  }
  await copySchema(schema,snapshot);
  const actor={requesterId:id(),operatorId:id(),permissions:["erase","hold","release","correct"] as const};
  const make=(client:RepairDb,subjectScope:typeof s,j=journal)=>createRightsService(client,installationId,
    async()=>({...subjectScope,...actor}),j,async()=>{});
  const erase=metadata(),hold=metadata(),heldErase=metadata();
  // Hold commits via a separate connection while erasure is between durable approval and journal publication.
  let entered!:()=>void,proceed!:()=>void;
  const admitted=new Promise<void>(r=>{entered=r;}),resume=new Promise<void>(r=>{proceed=r;});
  const waiting=make(db,held,{...journal,async record(a){entered();await resume;await journal.record(a);}}).eraseContact(held,heldErase);
  await admitted;
  try {await make(db,held).holdContact(held,hold,id(),new Date(Date.now()+86400000));}
  finally {proceed();}
  expect(await waiting).toBe("held");
  expect(await make(db,s).eraseContact(s,erase)).toBe("scrubbed");
  await copySchema(snapshot,restored);
  // Current independently retained hold catalog is imported before the restore gate.
  await h.client.query(`TRUNCATE ${restored}.privacy_holds; INSERT INTO ${restored}.privacy_holds SELECT * FROM ${schema}.privacy_holds;
    GRANT USAGE ON SCHEMA ${restored} TO ${roles.runtime};
    GRANT SELECT,UPDATE(mutex) ON ${restored}.privacy_scopes TO ${roles.runtime};
    GRANT SELECT,UPDATE(contact_ciphertext,scrubbed_at) ON ${restored}.customers TO ${roles.runtime};
    GRANT SELECT,INSERT,UPDATE(outcome,export_facts) ON ${restored}.privacy_requests TO ${roles.runtime};
    GRANT SELECT,INSERT,UPDATE(released_at,released_by) ON ${restored}.privacy_holds TO ${roles.runtime}`);
  const pool=new Pool({connectionString:h.databaseUrl,max:4,options:`-c role=${roles.runtime}`});pools.push(pool);
  const restoredDb=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",schema:restored,database:pool}));
  const read=async(key:string)=>(await h.client.query(`SELECT contact_ciphertext FROM ${restored}.customers WHERE id=$1`,[key])).rows[0].contact_ciphertext;
  let ready=false;
  const gate=async()=>{ready=false;await restoreContactSuppressions(restoredDb,journal,s,new AbortController().signal);ready=true;};
  const simulatedAccessOrDispatch=async(key:string)=>{if(!ready) throw Error("not ready");return read(key);};
  try {
    expect(await read(s.customerId)).toEqual(Buffer.from("synthetic-snapshot-canary"));
    await expect(gate()).rejects.toThrow();
    await expect(simulatedAccessOrDispatch(s.customerId)).rejects.toThrow("not ready");
    expect(await read(s.customerId)).toBeNull();
    expect(await read(held.customerId)).toEqual(Buffer.from("synthetic-snapshot-canary"));
    await make(restoredDb,held).releaseContact(held,metadata(),hold.id);
    await gate();
    expect(await simulatedAccessOrDispatch(s.customerId)).toBeNull();
    expect(await simulatedAccessOrDispatch(held.customerId)).toBeNull();
    expect(await simulatedAccessOrDispatch(live.customer)).toEqual(Buffer.from("synthetic"));
    expect((await h.client.query(`SELECT id,outcome FROM ${restored}.privacy_requests WHERE id=ANY($1::uuid[]) ORDER BY id`,[[erase.id,heldErase.id]])).rows)
      .toEqual([erase.id,heldErase.id].sort().map(key=>({id:key,outcome:"scrubbed"})));
    for(const table of ["purchase_receipts","credit_ledger_entries","refunds","adjustment_cases","subscription_events"]) {
      const result=await h.client.query(`SELECT count(*)::int AS n FROM ((SELECT * FROM ${snapshot}.${table}) EXCEPT (SELECT * FROM ${restored}.${table})) differences`);
      expect(result.rows[0].n).toBe(0);
    }
    await expect(make(restoredDb,s).correctContact(s,metadata(),Buffer.from("synthetic-replay-canary"))).rejects.toThrow();
  } finally {await restoredDb.close();}
});

test("C3 fence expiry during mutation rolls back and replacement generation resumes",async()=>{
  const scope=subject(),diagnostic=id(),store=postgresCleanupStore(cleanupDb,installationId);
  await h.client.query(`INSERT INTO ${schema}.privacy_diagnostics(id,project_id,environment,created_at,expires_at,approval_ref,ciphertext)
    VALUES($1,$2,'test',now()-interval '2 days',now()-interval '1 day',$3,$4)`,[diagnostic,projectId,id(),Buffer.from("synthetic")]);
  const job=(await acquireLease(db,scope,"privacy-expiry",1000))!;
  let mutated=false;
  const expiring=restrictedCleanup(cleanupDb,createCleanupProcessor({...store,async apply(tx,s,t){
    const changed=await store.apply(tx,s,t);mutated=changed;
    // Wait using the database clock so the post-mutation fence check must fail.
    await sql`SELECT pg_sleep(1.1)`.execute(tx.db);
    return changed;
  }}));
  const context:WorkContext={...scope,job,limit:1,deadline:Date.now()+10000,signal:new AbortController().signal,
    commit:()=>{throw Error("ordinary commit must not be used");}};
  expect(await expiring.work(context)).toMatchObject({healed:0});
  expect(mutated).toBe(true);
  expect((await h.client.query(`SELECT id FROM ${schema}.privacy_diagnostics WHERE id=$1`,[diagnostic])).rows).toEqual([{id:diagnostic}]);
  const replacement=(await acquireLease(db,scope,"privacy-expiry"))!;
  expect(await restrictedCleanup(cleanupDb,createCleanupProcessor(store)).work({...context,job:replacement})).toMatchObject({healed:1});
});

test("C2 failure after contact mutation rolls back the scrub but retains attributed intent",async()=>{
  const g=await graphFor();await insertGraph(h.client,schema,g);
  const s={...subject(),customerId:g.customer},r=metadata(),journal=postgresSuppressionJournal(journalDb);
  const actor={...s,requesterId:id(),operatorId:id(),permissions:["erase"] as const};
  const service=createRightsService(db,installationId,async()=>actor,journal,async()=>{});
  // Force a real database rollback after the contact update, before the transaction commits.
  await h.client.query(`CREATE FUNCTION ${schema}.privacy_test_abort_scrub() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.id='${g.customer}'::uuid AND NEW.contact_ciphertext IS NULL THEN
      RAISE EXCEPTION 'synthetic-scrub-failure-canary'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER privacy_test_abort_scrub AFTER UPDATE ON ${schema}.customers FOR EACH ROW
    EXECUTE FUNCTION ${schema}.privacy_test_abort_scrub()`);
  try {
    await expect(service.eraseContact(s,r)).rejects.not.toThrow("synthetic-scrub-failure-canary");
    expect(await journal.contains(s)).toBe(true);
    expect((await h.client.query(`SELECT outcome FROM ${schema}.privacy_requests WHERE id=$1`,[r.id])).rows).toEqual([{outcome:"pending"}]);
    expect((await h.client.query(`SELECT contact_ciphertext FROM ${schema}.customers WHERE id=$1`,[s.customerId])).rows[0].contact_ciphertext).toEqual(Buffer.from("synthetic"));
  } finally {
    await h.client.query(`DROP TRIGGER privacy_test_abort_scrub ON ${schema}.customers; DROP FUNCTION ${schema}.privacy_test_abort_scrub()`);
  }
  expect(await service.eraseContact(s,r)).toBe("scrubbed");
  expect(await service.eraseContact(s,r)).toBe("scrubbed");
});

test("privacy fixture expiry uses database time and cleanup advances only the eligible identity",async()=>{
  const scope=subject(),signal=new AbortController().signal;
  const token=(await h.client.query<{id:string}>(`SELECT id FROM ${schema}.checkout_tokens WHERE project_id=$1 AND environment='test'`,[projectId])).rows[0]!.id;
  const session=(await h.client.query<{id:string}>(`SELECT id FROM ${schema}.admin_sessions WHERE project_id=$1 AND environment='test'`,[projectId])).rows[0]!.id;
  const store=postgresCleanupStore(cleanupDb,installationId), applied:string[]=[];
  const processor=createCleanupProcessor({...store,async apply(tx,s,target){
    const changed=await store.apply(tx,s,target);
    if(changed) applied.push(target.kind+":"+target.id);
    return changed;
  }});
  const lease=(await acquireLease(db,scope,"privacy-boundary"))!;
  const context={...scope,job:lease,limit:2,deadline:Date.now()+30000,signal,
    commit:<T>(fn:Parameters<typeof withFence<T>>[2])=>withFence(cleanupDb,[lease],fn)};
  async function setBoundary(table:"checkout_tokens"|"admin_sessions",key:string,offset:"1 day"|"0 seconds"|"-1 second"){
    const result=await h.client.query<{relation:number}>(`UPDATE ${schema}.${table}
      SET expires_at=statement_timestamp()+$1::interval WHERE project_id=$2 AND environment='test' AND id=$3
      RETURNING CASE WHEN expires_at<statement_timestamp() THEN -1 WHEN expires_at=statement_timestamp() THEN 0 ELSE 1 END AS relation`,[offset,projectId,key]);
    expect(result.rowCount).toBe(1);
    return result.rows[0]!.relation;
  }
  expect(await processor.backlog(scope,signal)).toEqual({remaining:0,oldestAt:null});
  expect(await setBoundary("checkout_tokens",token,"1 day")).toBe(1);
  expect(await processor.work(context)).toMatchObject({processed:0,healed:0});
  expect(await setBoundary("checkout_tokens",token,"0 seconds")).toBe(0);
  expect(await processor.backlog(scope,signal)).toMatchObject({remaining:1});
  expect(await processor.work(context)).toMatchObject({processed:1,healed:1,error:null});
  expect(applied).toEqual(["capability:"+token]);
  expect((await h.client.query(`SELECT id FROM ${schema}.admin_sessions WHERE id=$1`,[session])).rows).toEqual([{id:session}]);
  expect(await setBoundary("admin_sessions",session,"-1 second")).toBe(-1);
  expect(await processor.work(context)).toMatchObject({processed:1,healed:1,error:null});
  expect(applied).toEqual(["capability:"+token,"session:"+session]);
  expect(await processor.work(context)).toMatchObject({processed:0,healed:0});
  expect(await processor.backlog(scope,signal)).toEqual({remaining:0,oldestAt:null});
  expect((await h.client.query(`SELECT id FROM ${schema}.checkout_tokens WHERE id=$1`,[token])).rows).toEqual([]);
  expect((await h.client.query(`SELECT id FROM ${schema}.admin_sessions WHERE id=$1`,[session])).rows).toEqual([]);
  for(const table of ["purchase_receipts","credit_ledger_entries","refunds","adjustment_cases","subscription_events"]) {
    expect((await h.client.query(`SELECT count(*)::int AS n FROM ${schema}.${table}`)).rows[0]!.n).toBe(1);
  }
});
