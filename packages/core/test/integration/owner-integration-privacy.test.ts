import { readFileSync } from "node:fs";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, test } from "vitest";
import { parseConfig } from "../../src/foundation/config";
import { createDatabaseClientFromConfig } from "../../src/infra/database/client";
import type { DatabaseSchema } from "../../src/infra/database/schema";
import { generateUuidV7 as id } from "../../src/infra/database/uuid";
import { acquireLease, releaseLease, type RepairDb } from "../../src/orchestration/reconciliation/leases";
import { startPostgres, type PostgresHarness } from "./postgres";
import { install, provision, roles } from "./owner-integration-fixtures";

const schema="privacy_test",journalSchema="privacy_journal",installationId="synthetic-installation";
let h:PostgresHarness,db:RepairDb,journalDb:RepairDb,cleanupDb:RepairDb,operatorDb:RepairDb;
const pools:Pool[]=[];
let projectId:string;
type PrivacyFixture={
  owner:PostgresHarness["client"];schema:string;projectId:string;
  db:RepairDb;journalDb:RepairDb;cleanupDb:RepairDb;operatorDb:RepairDb;
};

/** Same restricted operator grants for the shared and independently installed fixtures. */
async function grantPrivacyOperator(owner:PostgresHarness["client"],targetSchema:string) {
  await owner.query(`GRANT USAGE ON SCHEMA ${targetSchema} TO privacy_operator;
    GRANT SELECT,UPDATE(mutex,ready,readiness_nonce) ON privacy_scopes TO privacy_operator;
    GRANT SELECT,UPDATE(contact_ciphertext,scrubbed_at) ON customers TO privacy_operator;
    GRANT SELECT ON payments TO privacy_operator;
    GRANT SELECT,INSERT,UPDATE(outcome,export_facts) ON privacy_requests TO privacy_operator;
    GRANT SELECT,INSERT,UPDATE(released_at,released_by) ON privacy_holds TO privacy_operator;
    GRANT INSERT ON privacy_corrections TO privacy_operator;`);
}

/** Use the container's real clock for operational capabilities, not historic billing periods. */
async function futureOperationalExpiry(owner:PostgresHarness["client"]):Promise<Date> {
  return (await owner.query<{expires_at:Date}>("SELECT clock_timestamp()+interval '1 day' AS expires_at")).rows[0]!.expires_at;
}

/** One project per installed schema: isolate cleanup candidates and the independent journal
 * without draining shared rows, changing their holds, or relaxing the scheduler limit. */
async function withIsolatedPrivacy(run:(fixture:PrivacyFixture)=>Promise<void>):Promise<void> {
  const suffix=id().replaceAll("-","");
  const targetSchema="privacy_i_"+suffix,targetJournal="journal_i_"+suffix;
  await install(h,targetSchema);
  const owner=await h.connect();
  const ownPools:Pool[]=[],ownClients:RepairDb[]=[];
  const journalUrl=new URL(h.databaseUrl);journalUrl.pathname="/owner_journal";
  try {
    await owner.query(`SET search_path TO ${targetSchema}`);
    const targetProject=(await owner.query<{id:string}>("SELECT id FROM projects")).rows[0]!.id;
    await owner.query("INSERT INTO privacy_scopes(project_id,environment,installation_id) VALUES($1,'test',$2),($1,'live',$2)",[targetProject,installationId]);
    const journalOwner=new Pool({connectionString:journalUrl.toString(),max:1});
    try {
      await journalOwner.query(`CREATE SCHEMA ${targetJournal}; SET search_path TO ${targetJournal}`);
      await journalOwner.query(readFileSync(new URL("../../src/infra/database/migrations/privacy-journal.sql",import.meta.url),"utf8"));
      await journalOwner.query("INSERT INTO privacy_journal_scopes VALUES($1,$2,'test'),($1,$2,'live')",[installationId,targetProject]);
      await journalOwner.query(`GRANT USAGE ON SCHEMA ${targetJournal} TO privacy_journal_writer;
        GRANT SELECT ON privacy_journal_scopes TO privacy_journal_writer;
        GRANT SELECT,INSERT ON privacy_suppressions TO privacy_journal_writer;`);
    } finally {await journalOwner.end();}
    await grantPrivacyOperator(owner,targetSchema);
    function client(s:string,role:string,url=h.databaseUrl) {
      const pool=new Pool({connectionString:url,max:4,options:`-c role=${role}`});ownPools.push(pool);
      const c=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",schema:s,database:pool}));
      ownClients.push(c);return c;
    }
    await run({owner,schema:targetSchema,projectId:targetProject,db:client(targetSchema,roles.runtime),
      journalDb:client(targetJournal,"privacy_journal_writer",journalUrl.toString()),
      cleanupDb:client(targetSchema,roles.cleanup),operatorDb:client(targetSchema,"privacy_operator")});
  } finally {
    // The independent schema remains in the disposable container; all owned sessions
    // are awaited before the outer harness stops it, even after a failed assertion.
    const clients=await Promise.allSettled(ownClients.map(c=>c.close()));
    const closedPools=await Promise.allSettled(ownPools.map(pool=>pool.end()));
    const session=await Promise.allSettled([h.close(owner)]);
    const errors=[...clients,...closedPools,...session].flatMap(r=>r.status==="rejected"?[r.reason]:[]);
    if(errors.length)throw new AggregateError(errors,"isolated privacy fixture cleanup failed");
  }
}
beforeAll(async()=>{
  h=await startPostgres();await provision(h);await install(h,schema);
  projectId=(await h.client.query<{id:string}>(`SELECT id FROM ${schema}.projects`)).rows[0]!.id;

  await h.client.query(`SET search_path TO ${schema}`);
  await h.client.query(`INSERT INTO privacy_scopes(project_id,environment,installation_id) VALUES($1,'test',$2),($1,'live',$2)`,[projectId,installationId]);
  await h.client.query(`CREATE DATABASE owner_journal`);
  const journalUrl=new URL(h.databaseUrl); journalUrl.pathname="/owner_journal";
  const journalOwner=new Pool({connectionString:journalUrl.toString(),max:1});
  await journalOwner.query(`CREATE SCHEMA ${journalSchema}; SET search_path TO ${journalSchema}`);
  await journalOwner.query(readFileSync(new URL("../../src/infra/database/migrations/privacy-journal.sql",import.meta.url),"utf8"));
  await journalOwner.query(`INSERT INTO privacy_journal_scopes VALUES($1,$2,'test'),($1,$2,'live')`,[installationId,projectId]);
  await journalOwner.query(`CREATE ROLE privacy_journal_writer NOLOGIN;
    GRANT USAGE ON SCHEMA ${journalSchema} TO privacy_journal_writer;
    GRANT SELECT ON privacy_journal_scopes TO privacy_journal_writer;
    GRANT SELECT,INSERT ON privacy_suppressions TO privacy_journal_writer;`);
  await journalOwner.end();
  await h.client.query("CREATE ROLE privacy_operator NOLOGIN");
  await grantPrivacyOperator(h.client,schema);
  function client(s:string,role:string,url=h.databaseUrl) {
    const pool=new Pool({connectionString:url,max:4,options:`-c role=${role}`});pools.push(pool);
    return createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",schema:s,database:pool}));
  }
  db=client(schema,roles.runtime);journalDb=client(journalSchema,"privacy_journal_writer",journalUrl.toString());cleanupDb=client(schema,roles.cleanup);operatorDb=client(schema,"privacy_operator");
});
afterAll(async()=>{
  await Promise.allSettled([db?.close(),journalDb?.close(),cleanupDb?.close(),operatorDb?.close()]);
  await Promise.allSettled(pools.map(p=>p.end()));await h?.stop();
});

import {capacityPurchase,committed} from "./capacity-purchase-fixture";
import {resolveCustomer} from "../../src/domain/customers";
import {slice2Runtime} from "../../src/interfaces/http/webhooks/runtime";
import {dueCandidates} from "../../src/orchestration/reconciliation/due";
import type {ProviderAdapter} from "../../src/infra/providers/contract";
test("combined runtime keeps held and other-environment data while settling all three purchases",async()=>{
 const client=db,held=id();
 await h.client.query(`INSERT INTO privacy_diagnostics SELECT gen_random_uuid(),$1,'test',now()-interval '2 days',now()-interval '1 day',$2,$3 FROM generate_series(1,8)`,[projectId,id(),Buffer.from("sample")]);
 await h.client.query(`INSERT INTO privacy_diagnostics VALUES ($1,$2,'test',now()-interval '3 days',now()-interval '2 days',$3,$4),(gen_random_uuid(),$2,'live',now()-interval '3 days',now()-interval '2 days',$3,$4)`,[held,projectId,id(),Buffer.from("sample")]);
 await h.client.query(`INSERT INTO privacy_holds(id,project_id,environment,record_kind,record_id,owner_id,reason_ref,review_at)
 VALUES($1,$2,'test','diagnostic',$3,$4,$5,clock_timestamp()+interval '1 day')`,[id(),projectId,held,id(),id()]);

    const scope={projectId,environment:"test" as const};
    const identity={externalId:id()};
    const customer=await committed(client,tx=>resolveCustomer(tx,scope,identity,{scope,identity}));
    const targets:Awaited<ReturnType<typeof capacityPurchase>>[]=[];
    for(let i=0;i<3;i++){
      const t=await capacityPurchase(h,schema,client,scope,customer.customerId);
      targets.push(t);
      const due=i===2?null:"2026-01-01T00:00:00.123456Z";
      await h.client.query(`UPDATE ${schema}.provider_transactions SET next_reconcile_at=$1,remote_intent_id=$3 WHERE id=$2`,[due,t.dispatch.claim.attemptId,"pi_"+t.dispatch.claim.attemptId]);
      await h.client.query(`UPDATE ${schema}.payments SET next_reconcile_at=$1 WHERE attempt_id=$2`,[due,t.dispatch.claim.attemptId]);
    }
    // First opportunity is dated. The first runtime call must then pick the missing lane.
    expect((await committed(client,tx=>dueCandidates(tx,scope,"money",1,undefined,true)))[0]?.preferred_lane).toBe("dated");
    const reads:string[]=[];
    const noop={work:async()=>({processed:0,healed:0,skipped:0,error:null}),backlog:async()=>({remaining:0,oldestAt:null})};
    const runtime=slice2Runtime(client,scope,{policy:{destination:"synthetic",assignee:"review"},
      resolvePayment:async terms=>{
        const t=targets.find(t=>t.dispatch.claim.attemptId===terms.target.attemptId);
        if(!t)throw Error("Unexpected attempt");
        const providerScope={provider:"stripe",merchantRef:t.fact.binding.merchantRef,environment:"test",apiVersion:"2025-03-31.basil"} as const;
        const verifyPayment:ProviderAdapter["verifyPayment"]=async()=>{
          reads.push(t.dispatch.claim.attemptId);
          const at=Date.now(),captureId=t.fact.captureId;
          return {observations:[{...providerScope,reference:t.dispatch.reference,resource:"payment",source:"api_read",
            schemaVersion:1,observedAt:at,effectiveAt:at,ids:{charge:captureId,payment:captureId,intent:terms.remoteIntentId!},
            outcome:"verified_success",reason:"confirmed",nextAction:"none",amount:{kind:"canonical_money",amountMinor:100n,currency:"USD"}}]};
        };
        return {scope:providerScope,verifyPayment,region:"US",method:"card"};
      },destinations:new Map([["synthetic",async()=>{}]]),paused:()=>false,
      otherMoney:noop,subscriptions:noop,privacy:{
        installationId,operator:operatorDb,journal:journalDb,worker:cleanupDb,
        verify:async()=>{throw Error("No rights approval supplied");},deliver:async()=>{throw Error("No handoff");}
      },readNonPayment:async()=>({kind:"review"})});
    try{
      await expect(runtime.sweep({deadline:Date.now()+10000,requestMs:5000,reserveMs:1000})).rejects.toThrow();
      const routes=runtime.recoveryRoutes({rateKey:Buffer.alloc(32,1),pullVerifyOnStatus:false,clientIp:()=>"127.0.0.1"});
      const statusRequest=new Request("http://localhost/api/pay/sessions/synthetic/status");
      const attemptsBefore=(await h.client.query("SELECT count(*)::int AS n FROM login_attempts")).rows[0]!.n;
      expect((await routes.status(statusRequest,"synthetic")).status).toBe(503);
      expect((await h.client.query("SELECT count(*)::int AS n FROM login_attempts")).rows[0]!.n).toBe(attemptsBefore);
      await runtime.privacy!.restore(async()=>{},new AbortController().signal);
      expect((await routes.status(statusRequest,"synthetic")).status).toBe(404);
      const report=await runtime.sweep({deadline:Date.now()+30000,requestMs:10000,reserveMs:1000});console.info(JSON.stringify(report));expect(report.acquired).toBe(true);expect(report.byClass.cleanup.healed).toBe(8);}
    finally{await runtime.close();}
    expect(reads[0]).toBe(targets[2]!.dispatch.claim.attemptId);
    expect(new Set(reads)).toEqual(new Set(targets.map(t=>t.dispatch.claim.attemptId)));
    expect(reads).toHaveLength(3);
    const receipts=await h.client.query(`SELECT count(*)::int AS n FROM ${schema}.purchase_receipts WHERE customer_id=$1`,[customer.customerId]);
    expect(receipts.rows[0]!.n).toBe(3);

 const rows=await h.client.query("SELECT environment,id=$1 AS held FROM privacy_diagnostics ORDER BY environment",[held]);
 expect(rows.rows).toEqual([{environment:"live",held:false},{environment:"test",held:true}]);
});

test("installed cleanup denies legacy, direct mutation, forged scope and stale generation; quota is durable",async()=>{
  const active=id(),held=id(),scope={projectId,environment:"test" as const};
  await h.client.query(`INSERT INTO admin_sessions(id,project_id,environment,session_digest,authenticated_at,expires_at)
    VALUES($1,$3,'test',decode('aa','hex'),now(),now()+interval '1 day'),
      ($2,$3,'test',decode('bb','hex'),now()-interval '2 days',now()-interval '1 day')`,[active,held,projectId]);
  await h.client.query(`INSERT INTO privacy_holds(id,project_id,environment,record_kind,record_id,owner_id,reason_ref,review_at)
    VALUES($1,$2,'test','session',$3,$4,$5,now()+interval '1 day')`,[id(),projectId,held,id(),id()]);
  await h.client.query(`INSERT INTO admin_sessions(id,project_id,environment,session_digest,authenticated_at,expires_at)
    SELECT gen_random_uuid(),$1,'test',decode(md5(g::text),'hex'),now()-interval '2 days',now()-interval '1 day' FROM generate_series(1,27) g`,[projectId]);
  const lease=await acquireLease(db,scope,"repair:sweep");
  expect(lease).not.toBeNull();
  const worker=await h.connect();
  try {
    await worker.query(`SET ROLE ${roles.cleanup}; SET search_path TO pg_temp,public`);
    await expect(worker.query(`SELECT ${schema}.cleanup_expired()`)).rejects.toMatchObject({code:"42501"});
    await expect(worker.query(`DELETE FROM ${schema}.admin_sessions WHERE id=$1`,[active])).rejects.toMatchObject({code:"42501"});
    await expect(worker.query(`UPDATE ${schema}.job_leases SET generation=0`)).rejects.toMatchObject({code:"42501"});
    const nonce=(await h.client.query("SELECT readiness_nonce FROM privacy_scopes WHERE environment='test'")).rows[0]!.readiness_nonce;
    const call=(mode:string,owner:string,generation:string)=>worker.query(`SELECT ${schema}.privacy_cleanup_one($1,$2,$3,$4,$5,$6,$7) AS result`,[projectId,mode,installationId,lease!.id,owner,generation,nonce]);
    await expect(call("live",lease!.owner,lease!.generation)).rejects.toMatchObject({code:"42501"});
    await expect(call("test",id(),lease!.generation)).rejects.toMatchObject({code:"42501"});
    for(let n=0;n<25;n++) expect((await call("test",lease!.owner,lease!.generation)).rows[0]!.result).toBe("changed");
    await expect(call("test",lease!.owner,lease!.generation)).rejects.toMatchObject({code:"42501"});
    const remaining=await h.client.query("SELECT id FROM admin_sessions WHERE project_id=$1 AND environment='test'",[projectId]);
    expect(remaining.rows).toHaveLength(4);
    expect(remaining.rows.map(r=>r.id)).toEqual(expect.arrayContaining([active,held]));
    expect(await releaseLease(db,lease!)).toBe(true);
    await expect(call("test",lease!.owner,lease!.generation)).rejects.toMatchObject({code:"42501"});
  }finally{await h.close(worker);}
});

import { installedPrivacy } from "../../src/orchestration/privacy/installed";
import { financialGraph,insertGraph } from "./owner-integration-fixtures";
test("trusted installed rights restore imports current holds before opening readiness and preserves history",async()=>{
  const graph=financialGraph(projectId,"test",await futureOperationalExpiry(h.client));await insertGraph(h.client,schema,graph);
  const s={installationId,projectId,environment:"test" as const,customerId:graph.customer};
  const actor={...s,requesterId:id(),operatorId:id(),permissions:["access","correct","erase","hold","release"] as const};
  const metadata=()=>({id:id(),jurisdiction:"NG",dueAt:new Date(Date.now()+86400000),reviewerId:id(),copyRefs:[id()],recipientRefs:[id()],exceptionRefs:[id()]});
  let exports=0;
  const privacy=installedPrivacy(db,s,{installationId,worker:cleanupDb,operator:operatorDb,journal:journalDb,verify:async()=>actor,deliver:async()=>{exports++;}});
  await expect(privacy.rights.access(s,metadata())).rejects.toThrow();
  expect(exports).toBe(0);
  await privacy.rights.correctContact(s,metadata(),Buffer.from("synthetic-contact"));
  const row=async()=>(await h.client.query("SELECT contact_ciphertext,scrubbed_at FROM customers WHERE id=$1",[s.customerId])).rows[0]!;
  const before=await row();
  const erase=metadata();
  expect(await privacy.rights.eraseContact(s,erase)).toBe("scrubbed");
  // Synthetic restore of pre-erasure contact data while retaining the independent journal.
  await h.client.query("UPDATE customers SET contact_ciphertext=$2,scrubbed_at=NULL WHERE id=$1",[s.customerId,before.contact_ciphertext]);
  const hold=id();
  await expect(privacy.restore(async()=>{
    await h.client.query(`INSERT INTO privacy_holds(id,project_id,environment,record_kind,record_id,owner_id,reason_ref,review_at)
      VALUES($1,$2,'test','contact',$3,$4,$5,now()+interval '1 day')`,[hold,projectId,s.customerId,id(),id()]);
  },new AbortController().signal)).rejects.toThrow();
  expect(await privacy.ready()).toBe(false);expect(await row()).toEqual(before);
  await privacy.rights.releaseContact(s,metadata(),hold);
  const nonce=await privacy.restore(async()=>{},new AbortController().signal);
  expect(await privacy.ready()).toBe(true);
  await privacy.rights.access(s,metadata());
  expect(exports).toBe(1);
  const peer=installedPrivacy(db,s,{installationId,worker:cleanupDb,operator:operatorDb,journal:journalDb,verify:async()=>actor,deliver:async()=>{}});
  expect(await peer.ready()).toBe(false);
  await expect(peer.activate(id())).rejects.toThrow();
  expect(await peer.ready()).toBe(false);
  await peer.activate(nonce);
  expect(await peer.ready()).toBe(true);
  await privacy.restore(async()=>{},new AbortController().signal);
  expect(await peer.ready()).toBe(false);
  expect(await row()).toMatchObject({contact_ciphertext:null,scrubbed_at:expect.any(Date)});
  await expect(privacy.rights.correctContact(s,metadata(),Buffer.from("replay"))).rejects.toThrow();
  expect((await h.client.query("SELECT count(*)::int AS n FROM purchase_receipts WHERE customer_id=$1",[s.customerId])).rows[0]!.n).toBe(1);
  const worker=await h.connect();
  try{
    await worker.query(`SET ROLE ${roles.runtime}`);
    await expect(worker.query(`INSERT INTO ${schema}.privacy_requests(id) VALUES($1)`,[id()])).rejects.toMatchObject({code:"42501"});
  }finally{await h.close(worker);}
});

import { installedCleanup } from "../../src/orchestration/reconciliation/cleanup-installed";
import { runRepair } from "../../src/orchestration/reconciliation/runner";
test("installed cleanup retains five admissions under four busy peers and drains on the next sweep",async()=>{
  const scope={projectId,environment:"test" as const};
  await h.client.query(`INSERT INTO privacy_diagnostics
    SELECT gen_random_uuid(),$1,'test',now()-interval '2 days',now()-interval '1 day',$2,$3 FROM generate_series(1,25)`,[projectId,id(),Buffer.from("synthetic")]);
  const peer={work:async()=>({processed:1,healed:1,skipped:0,error:null}),backlog:async()=>({remaining:1,oldestAt:0})};
  const nonce=(await h.client.query("SELECT readiness_nonce FROM privacy_scopes WHERE environment='test'")).rows[0]!.readiness_nonce;
  const cleanup=installedCleanup(db,cleanupDb,{...scope,installationId},()=>nonce);
  const report=await runRepair(db,scope,{inbox:peer,money:peer,subscriptions:peer,hooks:peer,cleanup},
    {deadline:Date.now()+30000,requestMs:10000,reserveMs:1000});
  expect(report.processed).toBe(25);
  for(const kind of Object.keys(report.byClass) as Array<keyof typeof report.byClass>)
    expect(report.byClass[kind].processed).toBe(5);
  expect(report.byClass.cleanup.healed).toBe(5);
  const idle={work:async()=>({processed:0,healed:0,skipped:0,error:null}),backlog:async()=>({remaining:0,oldestAt:null})};
  const follow=await runRepair(db,scope,{inbox:idle,money:idle,subscriptions:idle,hooks:idle,cleanup},
    {deadline:Date.now()+30000,requestMs:10000,reserveMs:1000});
  expect(follow.byClass.cleanup.healed).toBeGreaterThanOrEqual(20);
  console.info({busyQuota:report.byClass.cleanup.healed,allAdmissions:report.processed,followup:follow.byClass.cleanup.healed});
});

import type { PaymentFact } from "../../src/orchestration/privacy/service";
import type { RightsAction } from "../../src/orchestration/privacy/rights";
import type { PgQueryConfig } from "../../src/infra/database/client";
import type { QueryConfig } from "pg";

const restoreSignal=()=>new AbortController().signal;
const request=()=>({id:id(),jurisdiction:"NG",dueAt:new Date(Date.now()+86400000),reviewerId:id(),
  copyRefs:[id()],recipientRefs:[id()],exceptionRefs:[id()]});
function barrier() {
  let enter!:()=>void,release!:()=>void;
  const entered=new Promise<void>(r=>{enter=r;});
  const released=new Promise<void>(r=>{release=r;});
  return {entered,release,wait:async()=>{enter();await released;}};
}
async function rightsScenario(environment:"test"|"live"="test",pause:()=>Promise<void>=async()=>{},
  fixture:PrivacyFixture={owner:h.client,schema,projectId,db,journalDb,cleanupDb,operatorDb}) {
  const expiresAt=await futureOperationalExpiry(fixture.owner);
  const g=financialGraph(fixture.projectId,environment,expiresAt);await insertGraph(fixture.owner,fixture.schema,g);
  const subject={installationId,projectId:fixture.projectId,environment,customerId:g.customer};
  const actor={...subject,requesterId:id(),operatorId:id(),permissions:["access","correct","erase","hold","release"] as RightsAction[]};
  const received:Array<{subject:typeof subject;facts:readonly PaymentFact[]}>=[];
  const deps={installationId,worker:fixture.cleanupDb,operator:fixture.operatorDb,journal:fixture.journalDb,
    verify:async()=>{await pause();return actor;},
    deliver:async(s:typeof subject,_id:string,facts:readonly PaymentFact[])=>{received.push({subject:s,facts});}};
  const privacy=installedPrivacy(fixture.db,subject,deps);
  const nonce=await privacy.restore(async()=>{},restoreSignal());
  return {subject,actor,deps,privacy,nonce,received,graph:g,expiresAt};
}
const requestRow=async(r:string)=>(await h.client.query("SELECT outcome,export_facts FROM privacy_requests WHERE id=$1",[r])).rows[0];
const persistentReady=async(environment="test")=>(await h.client.query("SELECT ready FROM privacy_scopes WHERE environment=$1",[environment])).rows[0]!.ready;
test("O1: every installed rights operation rejects a mismatched scope, even with an authorized actor",async()=>{
  const s=await rightsScenario("test"),live=await rightsScenario("live");
  const wrongProject={...s.subject,projectId:id()};
  for(const wrong of [live.subject,wrongProject,{...s.subject,installationId:"other"}]){
    Object.assign(s.actor,wrong);
    for(const operation of [
      (r:ReturnType<typeof request>)=>s.privacy.rights.access(wrong,r),
      (r:ReturnType<typeof request>)=>s.privacy.rights.correctContact(wrong,r,Buffer.from("synthetic")),
      (r:ReturnType<typeof request>)=>s.privacy.rights.appendCorrection(wrong,r,id(),id()),
      (r:ReturnType<typeof request>)=>s.privacy.rights.eraseContact(wrong,r),
      (r:ReturnType<typeof request>)=>s.privacy.rights.holdContact(wrong,r,id(),new Date(Date.now()+86400000)),
      (r:ReturnType<typeof request>)=>s.privacy.rights.releaseContact(wrong,r,id())
    ]) {
      const r=request();await expect(operation(r)).rejects.toMatchObject({code:"VALIDATION_ERROR"});
      expect(await requestRow(r.id)).toBeUndefined();
    }
  }
  Object.assign(live.actor,s.subject);
  await expect(live.privacy.rights.access(s.subject,request())).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  expect(s.received).toHaveLength(0);expect(live.received).toHaveLength(0);
  Object.assign(s.actor,s.subject);
  await s.privacy.rights.access(s.subject,request());
  expect(s.received).toHaveLength(1);expect(s.received[0]!.facts).toHaveLength(1);
});
test("O1: subject and request metadata are snapshotted before verifier awaits",async()=>{
  const b=barrier(),s=await rightsScenario("test",b.wait);
  const subject={...s.subject},r=request(),originalId=r.id;
  const access=s.privacy.rights.access(subject,r);
  await b.entered;
  Object.assign(subject,{environment:"live",projectId:id(),customerId:id()});r.id=id();r.copyRefs.push(id());
  b.release();await access;
  expect(s.received).toHaveLength(1);expect(s.received[0]!.subject).toEqual(s.subject);
  expect(await requestRow(originalId)).toMatchObject({outcome:"handed_off",export_facts:null});
  expect(await requestRow(r.id)).toBeUndefined();
});
test("O2: closure and successor rotation during verifier prevent claiming or dispatch",async()=>{
  for(const rotate of [false,true]){
    const b=barrier(),s=await rightsScenario("test",b.wait),r=request();
    const outcome=s.privacy.rights.access(s.subject,r).then(()=>false,()=>true);
    await b.entered;
    if(rotate){const peer=installedPrivacy(db,s.subject,s.deps);await peer.restore(async()=>{},restoreSignal());}
    else await h.client.query("UPDATE privacy_scopes SET ready=false,readiness_nonce=NULL WHERE environment='test'");
    b.release();expect(await outcome).toBe(true);
    expect(s.received).toHaveLength(0);expect(await requestRow(r.id)).toBeUndefined();
  }
});
test("O2: a committed read cannot dispatch after restore; exact retry remains pending and safe",async()=>{
  const s=await rightsScenario(),r=request(),b=barrier();
  // Pause after PostgreSQL commits the snapshot, before the app sees the acknowledgement.
  const pool=new Pool({connectionString:h.databaseUrl,max:2,options:"-c role=privacy_operator"});
  let armed=false;
  const wrapped={query:pool.query.bind(pool),connect:async()=>{
    const c=await pool.connect();
    return {query:async(q:PgQueryConfig)=>{
      const result=await c.query(q as QueryConfig);
      if(armed&&q.text==="COMMIT"){armed=false;await b.wait();}
      return result;
    },release:(err?:boolean|Error)=>c.release(err)};
  }};
  const operator=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",schema,database:wrapped}));
  try {
    const p=installedPrivacy(db,s.subject,{...s.deps,operator});
    await p.activate(s.nonce);armed=true;
    const access=p.rights.access(s.subject,r).then(()=>false,()=>true);
    await b.entered;
    expect(await requestRow(r.id)).toMatchObject({outcome:"pending",export_facts:expect.any(Array)});
    const peer=installedPrivacy(db,s.subject,s.deps);await peer.restore(async()=>{},restoreSignal());
    b.release();expect(await access).toBe(true);expect(s.received).toHaveLength(0);
    await peer.rights.access(s.subject,r);
    expect(s.received).toHaveLength(1);expect(await requestRow(r.id)).toMatchObject({outcome:"handed_off",export_facts:null});
  } finally {b.release();await operator.close();await pool.end();}
});
/** Owner-side observations never grant cleanup authority. Check every due row and stable IDs. */
async function dueRows(fixture:PrivacyFixture) {
  return (await fixture.owner.query<{environment:string;kind:string;id:string}>(`SELECT s.environment,d.kind,d.id FROM privacy_scopes s
    CROSS JOIN LATERAL privacy_due(s.project_id,s.environment,s.network_window_ms) d
    WHERE s.project_id=$1 ORDER BY s.environment,d.due_at,d.kind,d.id`,[fixture.projectId])).rows;
}
async function operationalRows(fixture:PrivacyFixture) {
  return (await fixture.owner.query<{kind:string;id:string;expires_at:Date}>(`SELECT 'capability' AS kind,id,expires_at FROM checkout_tokens WHERE project_id=$1 AND environment='test'
    UNION ALL SELECT 'session',id,expires_at FROM admin_sessions WHERE project_id=$1 AND environment='test' ORDER BY kind,id`,[fixture.projectId])).rows;
}
test("O3: stale replicas and direct workers cannot reuse old sweep lease across an epoch",async()=>withIsolatedPrivacy(async fixture=>{
  const {owner,db,projectId,schema}=fixture;
  const s=await rightsScenario("test",async()=>{},fixture),scope={projectId,environment:"test" as const};
  const lease=(await acquireLease(db,scope,"repair:sweep"))!;
  const diagnostic=id();
  await owner.query("INSERT INTO privacy_diagnostics VALUES($1,$2,'test',now()-interval '2 days',now()-interval '1 day',$3,$4)",
    [diagnostic,projectId,id(),Buffer.from("synthetic")]);
  const originalDue=await dueRows(fixture);
  expect(originalDue).toEqual([{environment:"test",kind:"diagnostic",id:diagnostic}]);
  const protectedRows=await operationalRows(fixture);
  expect(protectedRows.map(r=>r.expires_at)).toEqual([s.expiresAt,s.expiresAt]);
  const worker=await h.connect(),lock=await h.connect();
  const work=(job:typeof lease)=>({...scope,job,limit:1,signal:restoreSignal(),deadline:Date.now()+10000,commit:async()=>{throw Error("unused");}});
  try {
    await worker.query(`SET ROLE ${roles.cleanup}`);
    // Block on the canonical sweep lease lock, then rotate the scope before the worker can mutate.
    await lock.query("BEGIN");
    await lock.query(`SELECT 1 FROM ${schema}.job_leases WHERE id=$1 FOR UPDATE`,[lease.id]);
    const pending=s.privacy.cleanup.work(work(lease));
    for(let i=0;i<100;i++){
      const waiting=await owner.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%privacy_cleanup_one%'");
      if(waiting.rowCount) break;
      if(i===99) throw Error("cleanup did not reach lease lock");
      await new Promise(r=>setTimeout(r,10));
    }
    const peer=installedPrivacy(db,scope,s.deps);
    const nonce=await peer.restore(async()=>{},restoreSignal());
    await lock.query("COMMIT");
    expect((await pending).healed).toBe(0);
    expect(await dueRows(fixture)).toEqual(originalDue);
    const direct=(n:string)=>worker.query(`SELECT ${schema}.privacy_cleanup_one($1,'test',$2,$3,$4,$5,$6)`,
      [projectId,installationId,lease.id,lease.owner,lease.generation,n]);
    await expect(direct(s.nonce)).rejects.toMatchObject({code:"42501"});
    await expect(direct(nonce)).rejects.toMatchObject({code:"42501"});
    // Even an unchanged generation write and a future admission timestamp cannot restamp it.
    await owner.query("UPDATE job_leases SET generation=generation,started_at=clock_timestamp()+interval '1 minute' WHERE id=$1",[lease.id]);
    await expect(direct(nonce)).rejects.toMatchObject({code:"42501"});
    expect((await owner.query("SELECT sweep_epoch FROM privacy_scopes WHERE environment='test'")).rows[0]!.sweep_epoch).toBe(s.nonce);
    await expect(worker.query(`UPDATE ${schema}.privacy_scopes SET sweep_epoch=$1`,[nonce])).rejects.toMatchObject({code:"42501"});
    expect((await peer.cleanup.work(work(lease))).healed).toBe(0);
    expect((await s.privacy.cleanup.work(work(lease))).healed).toBe(0);
    expect(await dueRows(fixture)).toEqual(originalDue);
    expect((await owner.query("SELECT id FROM privacy_diagnostics WHERE id=$1",[diagnostic])).rowCount).toBe(1);
    // Restore the artificial timestamp before testing the scheduler's real admission gap.
    await owner.query("UPDATE job_leases SET started_at=clock_timestamp()-interval '1 second' WHERE id=$1",[lease.id]);
    expect(await releaseLease(db,lease)).toBe(true);
    const fresh=await acquireLease(db,scope,"repair:sweep");
    if(!fresh) throw Error("fresh sweep admission missing");
    try {
      expect((await peer.cleanup.work({...work(fresh),environment:"live"})).healed).toBe(0);
      await expect(peer.cleanup.backlog({...scope,environment:"live"},restoreSignal())).rejects.toThrow();
      expect(await dueRows(fixture)).toEqual(originalDue);
      expect((await peer.cleanup.work(work(fresh))).healed).toBe(1);
      expect((await owner.query("SELECT id FROM privacy_diagnostics WHERE id=$1",[diagnostic])).rowCount).toBe(0);
      expect(await dueRows(fixture)).toEqual([]);
      expect(await operationalRows(fixture)).toEqual(protectedRows);
      console.info("G30_O3 "+JSON.stringify({projectId,diagnostic,originalDue,protectedRows,freshRemoved:diagnostic}));
    }finally{await releaseLease(db,fresh);}
  }finally{await lock.query("ROLLBACK");await h.close(lock);await h.close(worker);await releaseLease(db,lease);}
}));
// Earlier eligible backlog and equal deadlines are deliberate, not artifacts of the wall clock.
test.each(["earlier","equal"] as const)("O3 ordering: %s due rows change exactly one record per authorized admission",async mode=>withIsolatedPrivacy(async fixture=>{
  const {owner,db,projectId}=fixture,scope={projectId,environment:"test" as const};
  const s=await rightsScenario("test",async()=>{},fixture);
  const ops=await operationalRows(fixture);
  expect(ops).toHaveLength(2);
  expect(ops.map(r=>r.expires_at)).toEqual([s.expiresAt,s.expiresAt]);
  expect((await owner.query("SELECT expires_at FROM checkout_sessions WHERE id=$1",[s.graph.session])).rows).toEqual([{expires_at:s.expiresAt}]);
  // The operational override does not move the historical paid period.
  expect((await owner.query("SELECT period_start,period_end FROM billing_occurrences WHERE id=$1",[s.graph.occurrence])).rows)
    .toEqual([{period_start:new Date("2026-01-01T00:00:00Z"),period_end:new Date("2027-01-01T00:00:00Z")}]);
  expect(await dueRows(fixture)).toEqual([]);
  const capability=ops[0]!.id,session=ops[1]!.id;
  const earlier=(await owner.query<{anchor:Date}>("SELECT clock_timestamp()-interval '2 days' AS anchor")).rows[0]!.anchor,diagnosticAt=new Date(earlier.getTime()+(mode==="earlier"?86400000:0));
  const sessionAt=new Date(earlier.getTime()+(mode==="earlier"?1000:0));
  await owner.query("UPDATE checkout_tokens SET expires_at=$2 WHERE id=$1",[capability,earlier]);
  await owner.query("UPDATE admin_sessions SET expires_at=$2 WHERE id=$1",[session,sessionAt]);
  const sorted=[id(),id()].sort(),diagnostic=sorted[0]!,tied=sorted[1]!;
  const held=id(),backoff=id(),live=id();
  const old=new Date(earlier.getTime()-86400000);
  for(const [record,environment,due] of [[diagnostic,"test",diagnosticAt],[tied,"test",diagnosticAt],[held,"test",old],[backoff,"test",old],[live,"live",old]] as const) {
    await owner.query("INSERT INTO privacy_diagnostics VALUES($1,$2,$3,$4,$5,$6,$7)",
      [record,projectId,environment,new Date(due.getTime()-86400000),due,id(),Buffer.from("synthetic")]);
  }
  await owner.query("INSERT INTO privacy_holds(id,project_id,environment,record_kind,record_id,owner_id,reason_ref,review_at) VALUES($1,$2,'test','diagnostic',$3,$4,$5,$6)",
    [id(),projectId,held,id(),id(),s.expiresAt]);
  await owner.query("INSERT INTO privacy_retries(project_id,environment,record_kind,record_id,next_at,failures) VALUES($1,'test','diagnostic',$2,$3,1)",
    [projectId,backoff,s.expiresAt]);
  const actual=async()=>(await owner.query<{kind:string;id:string;environment:string}>(`SELECT 'capability' AS kind,id,environment FROM checkout_tokens WHERE project_id=$1
    UNION ALL SELECT 'session',id,environment FROM admin_sessions WHERE project_id=$1
    UNION ALL SELECT 'diagnostic',id,environment FROM privacy_diagnostics WHERE project_id=$1 ORDER BY kind,id,environment`,[projectId])).rows;
  const financial=async()=>(await owner.query(`SELECT
    (SELECT count(*)::int FROM payments WHERE project_id=$1) AS payments,
    (SELECT count(*)::int FROM purchase_receipts WHERE project_id=$1) AS receipts,
    (SELECT count(*)::int FROM entitlement_grants WHERE project_id=$1) AS grants,
    (SELECT count(*)::int FROM refunds WHERE project_id=$1) AS refunds`,[projectId])).rows[0];
  const retainedFinance=await financial();
  const before=await actual();
  expect(before).toHaveLength(7);
  const expectedOrder=mode==="earlier"?[capability,session,diagnostic,tied]:[capability,diagnostic,tied,session];
  const lease=await acquireLease(db,scope,"repair:sweep");
  if(!lease)throw Error("isolated ordering sweep admission missing");
  try {
    let remaining=before;
    for(const record of expectedOrder) {
      const result=await s.privacy.cleanup.work({...scope,job:lease,limit:1,signal:restoreSignal(),deadline:Date.now()+10000,commit:async()=>{throw Error("unused");}});
      expect(result).toMatchObject({processed:1,healed:1,skipped:0,error:null});
      expect(remaining.filter(r=>r.id===record)).toHaveLength(1);
      const expected=remaining.filter(r=>r.id!==record);
      const after=await actual();
      expect(after).toEqual(expected);
      expect(await financial()).toEqual(retainedFinance);
      console.info("G30_ORDER "+JSON.stringify({mode,projectId,removed:remaining.find(r=>r.id===record),before:remaining,after,earlier,sessionAt,diagnosticAt,held,backoff,live,retainedFinance}));
      remaining=after;
    }
    expect(remaining.map(r=>r.id).sort()).toEqual([held,backoff,live].sort());
    expect((await owner.query("SELECT record_id FROM privacy_holds WHERE record_id=$1 AND released_at IS NULL",[held])).rowCount).toBe(1);
    expect((await owner.query("SELECT record_id FROM privacy_retries WHERE record_id=$1 AND next_at>clock_timestamp()",[backoff])).rowCount).toBe(1);
    expect((await s.privacy.cleanup.work({...scope,job:lease,limit:1,signal:restoreSignal(),deadline:Date.now()+10000,commit:async()=>{throw Error("unused");}})).healed).toBe(0);
    expect(await actual()).toEqual(remaining);
  } finally {await releaseLease(db,lease);}
}));
test("O4: pending and invalid activation never open readiness; competing restore preserves successor",async()=>{
  const s=await rightsScenario(),invalid=installedPrivacy(db,s.subject,{...s.deps,worker:operatorDb});
  await expect(invalid.activate(s.nonce)).rejects.toThrow();
  expect(await invalid.ready()).toBe(false);expect(await s.privacy.ready()).toBe(true);
  await expect(invalid.restore(async()=>{},restoreSignal())).rejects.toThrow();
  expect(await persistentReady()).toBe(false);
  const b=barrier(),p=installedPrivacy(db,s.subject,s.deps),cancel=new AbortController();
  const restoring=p.restore(b.wait,cancel.signal).then(()=>false,()=>true);
  await b.entered;expect(await persistentReady()).toBe(false);expect(await p.ready()).toBe(false);
  const candidate=(await h.client.query("SELECT readiness_nonce FROM privacy_scopes WHERE environment='test'")).rows[0]!.readiness_nonce;
  const peer=installedPrivacy(db,s.subject,s.deps);
  await expect(peer.activate(candidate)).rejects.toThrow();expect(await peer.ready()).toBe(false);
  const nonce=await peer.restore(async()=>{},restoreSignal());
  cancel.abort();b.release();expect(await restoring).toBe(true);
  expect(await persistentReady()).toBe(true);expect(await peer.ready()).toBe(true);
  const joined=installedPrivacy(db,s.subject,s.deps);await joined.activate(nonce);expect(await joined.ready()).toBe(true);
  const badRuntime=installedPrivacy(cleanupDb,s.subject,s.deps);
  await expect(badRuntime.activate(nonce)).rejects.toThrow();
  expect(await peer.ready()).toBe(true);
});

test("O2: epoch is rechecked after waiting on the scope mutex, before claiming or reading",async()=>{
  const s=await rightsScenario(),r=request(),lock=await h.connect();
  let pending:Promise<boolean>|undefined;
  try {
    await lock.query("BEGIN");
    await lock.query(`SELECT 1 FROM ${schema}.privacy_scopes WHERE project_id=$1 AND environment='test' FOR UPDATE`,[projectId]);
    pending=s.privacy.rights.access(s.subject,r).then(()=>false,()=>true);
    for(let i=0;i<100;i++){
      const waiting=await h.client.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%readiness_nonce%FOR UPDATE%'");
      if(waiting.rowCount) break;
      if(i===99) throw Error("export did not reach scope lock");
      await new Promise(r=>setTimeout(r,10));
    }
    await lock.query(`UPDATE ${schema}.privacy_scopes SET ready=false,readiness_nonce=NULL WHERE project_id=$1 AND environment='test'`,[projectId]);
    await lock.query("COMMIT");
    expect(await pending).toBe(true);
    expect(await requestRow(r.id)).toBeUndefined();expect(s.received).toHaveLength(0);
  }finally{await lock.query("ROLLBACK");await pending;await h.close(lock);}
});
test("O4: cancelled restore leaves the candidate closed; wrong database cannot activate a healthy epoch",async()=>{
  const s=await rightsScenario(),b=barrier(),abort=new AbortController();
  const pending=s.privacy.restore(b.wait,abort.signal).then(()=>false,()=>true);
  await b.entered;
  abort.abort();b.release();expect(await pending).toBe(true);
  expect(await persistentReady()).toBe(false);expect(await s.privacy.ready()).toBe(false);
  const nonce=await s.privacy.restore(async()=>{},restoreSignal());
  const wrongUrl=new URL(h.databaseUrl);wrongUrl.pathname="/owner_journal";
  const pool=new Pool({connectionString:wrongUrl.toString(),max:1,options:`-c role=${roles.cleanup}`});
  const other=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",schema,database:pool}));
  try {
    const peer=installedPrivacy(db,s.subject,{...s.deps,worker:other});
    await expect(peer.activate(nonce)).rejects.toThrow();
    expect(await peer.ready()).toBe(false);expect(await persistentReady()).toBe(true);
    expect(await s.privacy.ready()).toBe(true);
  }finally{await other.close();await pool.end();}
});
