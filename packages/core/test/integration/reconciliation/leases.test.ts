import { Pool } from "pg";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, test } from "vitest";
import { parseConfig } from "../../../src/foundation/config";
import { createDatabaseClientFromConfig, type DatabaseClient } from "../../../src/infra/database/client";
import type { DatabaseSchema } from "../../../src/infra/database/schema";
import { startPostgres, type PostgresHarness } from "../postgres";
import { install, provision, roles } from "../initial-schema-fixtures";
import { acquireLease, releaseLease, heartbeat, withFence, resourceKey } from "../../../src/orchestration/reconciliation/leases";

const schema = "repair_test";
let h: PostgresHarness;
let a: DatabaseClient<DatabaseSchema>;
let b: DatabaseClient<DatabaseSchema>;
let pools: Pool[] = [];
let projectId: string;
beforeAll(async () => {
  h = await startPostgres();
  await provision(h);
  await install(h, schema);
  projectId = (await h.client.query<{id: string}>(`SELECT id FROM ${schema}.projects`)).rows[0]!.id;
  pools = [0, 1].map(() => new Pool({connectionString: h.databaseUrl, max: 4, options: `-c role=${roles.runtime}`}));
  [a,b] = pools.map(database => createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test", deployment:"local", schema, database}))) as [typeof a, typeof b];
});
afterAll(async () => {
  await Promise.allSettled([a?.close(),b?.close()]);
  await Promise.allSettled(pools.map(p => p.end()));
  await h?.stop();
});

test("expired owner cannot release heartbeat or finalize after replacement", async () => {
  const scope = {projectId, environment:"test" as const};
  const old = (await acquireLease(a, scope, "repair"))!;
  await h.client.query(`UPDATE ${schema}.job_leases SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1`,[old.id]);
  const replacement = (await acquireLease(b, scope, "repair"))!;
  expect(BigInt(replacement.generation)).toBe(BigInt(old.generation)+1n);
  expect(await heartbeat(a, old)).toBe(false);
  expect(await releaseLease(a, old)).toBe(false);
  await expect(withFence(a, [old], async () => "obsolete")).rejects.toThrow();
  expect(await withFence(b, [replacement], async () => "current")).toBe("current");
});
test("four tabs and cron share a live resource claim; scopes stay independent", async () => {
  const scope = {projectId,environment:"test" as const};
  const key = resourceKey("account-a","payment","original-reference");
  const claims = await Promise.all([a,b,a,b].map(db => acquireLease(db,scope,key,15000,3000)));
  expect(claims.filter(Boolean)).toHaveLength(1);
  const winner = claims.find(c=>c!==null)!;
  expect(await acquireLease(b,scope,key,15000,3000)).toBeNull();
  expect(await acquireLease(b,{...scope,environment:"live"},key,15000,3000)).not.toBeNull();
  expect(await releaseLease(a,winner)).toBe(true);
  expect(await acquireLease(b,scope,key,15000,3000)).toBeNull();
});

import { runRepair, repairClasses, type RepairProcessors } from "../../../src/orchestration/reconciliation/runner";
import { observeResource } from "../../../src/orchestration/reconciliation/observation";

test("F18/F19 runner gives every class progress under 10000 due items and 429s, persists rotation and success",async()=>{
  const scope={projectId,environment:"live" as const};
  await h.client.query(`CREATE TABLE ${schema}.repair_fixture(class text, id integer, due timestamptz, done boolean DEFAULT false, PRIMARY KEY(class,id));
    GRANT SELECT, UPDATE ON ${schema}.repair_fixture TO "${roles.runtime}"`);
  for (const kind of repairClasses) {
    await h.client.query(`INSERT INTO ${schema}.repair_fixture(class,id,due) SELECT $1,g,CASE WHEN g%2=0 THEN NULL ELSE clock_timestamp()-interval '1 minute' END FROM generate_series(1,2000) g`,[kind]);
  }
  const order:string[]=[];
  const processors = Object.fromEntries(repairClasses.map(k=>[k,{
    async work({limit,commit}:Parameters<RepairProcessors[typeof k]["work"]>[0]) {
      order.push(k);
      const n=await commit(async tx=>{
        const changed=await sql`UPDATE repair_fixture SET done=true WHERE (class,id) IN
          (SELECT class,id FROM repair_fixture WHERE class=${k} AND NOT done
          AND (due IS NULL OR due<=clock_timestamp()) ORDER BY due NULLS FIRST,id LIMIT ${limit}) RETURNING id`.execute(tx.db);
        return changed.rows.length;
      });
      return {processed:n,healed:k==="money"?0:n,skipped:0,error:k==="money"?"rate_limited":null};
    },
    async backlog(){
      const rows=await h.client.query<{remaining:string;oldest:Date}>(`SELECT count(*) AS remaining,min(coalesce(due,clock_timestamp()-interval '1 minute')) AS oldest FROM ${schema}.repair_fixture WHERE class=$1 AND NOT done`,[k]);
      return {remaining:Number(rows.rows[0]!.remaining),oldestAt:rows.rows[0]!.oldest?.getTime()??null};
    }
  }])) as unknown as RepairProcessors;
  const started=Date.now();
  const first=await runRepair(a,scope,processors,{deadline:started+30000,requestMs:1000,reserveMs:1000});
  expect(first.processed).toBe(25);
  expect(first.remaining).toBe(9975);
  expect(first.error).toBe("partial_failure");
  expect(repairClasses.every(k=>first.byClass[k].processed===5)).toBe(true);
  const second=await runRepair(b,scope,processors,{deadline:Date.now()+30000,requestMs:1000,reserveMs:1000});
  expect(second.processed).toBe(25);
  expect(order[0]).not.toBe(order[25]);
  console.info("synthetic PostgreSQL workload", JSON.stringify({first,second,processedPerSecond:50/((Date.now()-started)/1000)}));
  const job=(await h.client.query(`SELECT started_at,last_success_at,last_error_code FROM ${schema}.job_leases WHERE project_id=$1 AND environment='live' AND job_key='repair:sweep'`,[projectId])).rows[0];
  expect(job).toMatchObject({last_success_at:null,last_error_code:"partial_failure"});
  const healthy=Object.fromEntries(repairClasses.map(k=>[k,{...processors[k],async work(){return {processed:0,healed:0,skipped:0,error:null};}}])) as unknown as RepairProcessors;
  expect((await runRepair(b,scope,healthy,{deadline:Date.now()+30000,requestMs:1000,reserveMs:1000})).error).toBeNull();
  expect((await h.client.query(`SELECT last_success_at,last_error_code FROM ${schema}.job_leases WHERE project_id=$1 AND environment='live' AND job_key='repair:sweep'`,[projectId])).rows[0]).toMatchObject({last_success_at:expect.any(Date),last_error_code:null});
});

test("slow original read cannot apply after expiry; replacement reads original identity, other tabs coalesce",async()=>{
  const scope={projectId,environment:"test" as const};
  const identity={accountId:"account-b",kind:"payment",originalId:"original-reference"};
  let enter!:()=>void, resume!:()=>void;
  const entered=new Promise<void>(r=>{enter=r;});
  const barrier=new Promise<void>(r=>{resume=r;});
  const applied:string[]=[];
  const opts={deadline:Date.now()+20000,reserveMs:1000};
  const old=observeResource(a,scope,identity,opts,async()=>{enter(); await barrier; return {kind:"verified" as const,value:"old"};},async(_tx,result)=>{if(result.kind==="verified")applied.push(result.value);});
  await entered;
  const competing=await Promise.all([a,b,a,b].map(db=>observeResource(db,scope,identity,opts,async()=>{throw new Error("duplicate read");},async()=>{})));
  expect(competing).toEqual(["busy","busy","busy","busy"]);
  await h.client.query(`UPDATE ${schema}.job_leases SET lease_until=clock_timestamp()-interval '1 second',started_at=clock_timestamp()-interval '4 seconds' WHERE project_id=$1 AND environment='test' AND job_key IN ($2,$3)`,[projectId,resourceKey(identity.accountId,identity.kind,identity.originalId),resourceKey(identity.accountId,"account","")]);
  expect(await observeResource(b,scope,identity,opts,async()=>({kind:"verified",value:"replacement"}),async(_tx,result)=>{if(result.kind==="verified")applied.push(result.value);})).toBe("applied");
  resume();
  await expect(old).rejects.toThrow();
  expect(applied).toEqual(["replacement"]);
});

import { generateUuidV7 as id } from "../../../src/infra/database/uuid";
import { runTransaction, type DatabaseTransaction } from "../../../src/infra/database/transaction";
import { resolveCustomer, bindProviderCustomer } from "../../../src/domain/customers";
import { approveRevision, createOrder, openCheckout } from "../../../src/domain/checkout/orders";
import { claimCheckout } from "../../../src/domain/checkout/attempts";
import { settleObservation, type VerifiedObservation } from "../../../src/domain/settlement";
import { insert } from "../initial-schema-fixtures";
import { dueCandidates } from "../../../src/orchestration/reconciliation/due";

async function tx<T>(work:(t:DatabaseTransaction<DatabaseSchema>)=>Promise<T>):Promise<T>{
  const result=await runTransaction(a,work);
  if(result.status!=="committed")throw result.error;
  return result.value;
}
test("T11 closed browser and no webhook: outage stays pending, original reference settles via domain; conflict never creates a second receipt",async()=>{
  const scope={projectId,environment:"test" as const};
  const identity={externalId:id()};
  const customer=await tx(t=>resolveCustomer(t,scope,identity,{scope,identity}));
  const binding={...scope,accountId:id(),provider:"stripe" as const,merchantRef:id()};
  await insert(h.client,schema,"merchant_provider_accounts",{id:binding.accountId,project_id:projectId,environment:"test",provider:"stripe",merchant_ref:binding.merchantRef,verified_at:new Date()});
  await insert(h.client,schema,"credential_versions",{id:id(),project_id:projectId,environment:"test",account_id:binding.accountId,purpose:"api",version:1,source:"environment",activated_at:new Date()});
  const remoteCustomerId=id();
  await tx(t=>bindProviderCustomer(t,customer,binding,remoteCustomerId,{customer,binding,remoteId:remoteCustomerId}));
  const orderId=await tx(t=>createOrder(t,customer,id()));
  const order={...customer,orderId};
  const revisionId=await tx(t=>approveRevision(t,order,{mode:"payment",amountMinor:100n,currency:"USD",terms:{features:["download"]}}));
  const sessionId=await tx(t=>openCheckout(t,order,revisionId,new Date(Date.now()+120000)));
  const dispatch=await tx(t=>claimCheckout(t,{...order,sessionId,binding,credentialVersion:1}));
  if(dispatch.kind!=="dispatch")throw new Error("Expected dispatch");
  await h.client.query(`UPDATE ${schema}.provider_transactions SET next_reconcile_at=NULL WHERE id=$1`,[dispatch.claim.attemptId]);
  expect(await tx(t=>dueCandidates(t,scope,"money",25))).toContainEqual(expect.objectContaining({id:dispatch.claim.attemptId,original_id:dispatch.reference}));
  expect(await tx(t=>dueCandidates(t,{...scope,environment:"live"},"money",25))).toEqual([]);
  const resource={accountId:binding.accountId,kind:"payment",originalId:dispatch.reference};
  const opts=()=>({deadline:Date.now()+10000,reserveMs:1000});
  const expireAdmission=()=>h.client.query(`UPDATE ${schema}.job_leases SET started_at=clock_timestamp()-interval '4 seconds' WHERE project_id=$1 AND environment='test' AND job_key IN ($2,$3)`,[projectId,resourceKey(resource.accountId,resource.kind,resource.originalId),resourceKey(resource.accountId,"account","")]);
  const fact:VerifiedObservation={kind:"capture",captureId:id(),capturedAt:new Date(),binding,customerId:customer.customerId,remoteCustomerId,reference:dispatch.reference,revisionId,mode:"payment",amountMinor:100n,currency:"USD",factKey:id(),source:"reconciliation",correlationId:id(),generation:dispatch.claim.generation};
  const apply=async(t:DatabaseTransaction<DatabaseSchema>,result:import("../../../src/orchestration/reconciliation/observation").Observation<VerifiedObservation>)=>{
    if(result.kind==="verified")await settleObservation(t,dispatch.claim,result.value,{destination:"synthetic",assignee:"review"});
  };
  expect(await observeResource(a,scope,resource,opts(),async()=>({kind:"unavailable"}),apply)).toBe("applied");
  expect((await tx(t=>t.db.selectFrom("payments").select("status").where("attempt_id","=",dispatch.claim.attemptId).executeTakeFirstOrThrow())).status).toBe("pending");
  await expireAdmission();
  const inactive={async work(){return {processed:0,healed:0,skipped:0,error:null};},async backlog(){return {remaining:0,oldestAt:null};}};
  const money={...inactive,async work(context:Parameters<RepairProcessors["money"]["work"]>[0]){
    const candidates=await tx(t=>dueCandidates(t,scope,"money",context.limit));
    if(!candidates.some(c=>c.id===dispatch.claim.attemptId))return inactive.work();
    const result=await observeResource(b,scope,resource,{deadline:context.deadline,reserveMs:200,signal:context.signal,job:context.job},async c=>{
      expect(c.identity.originalId).toBe(dispatch.reference);
      return {kind:"verified",value:fact};
    },apply);
    return {processed:result==="applied"?1:0,healed:result==="applied"?1:0,skipped:result==="busy"?1:0,error:null};
  }};
  const report=await runRepair(b,scope,{inbox:inactive,money,subscriptions:inactive,hooks:inactive,cleanup:inactive},
    {deadline:Date.now()+10000,requestMs:1500,reserveMs:500});
  expect(report.healed).toBe(1);
  await expireAdmission();
  // A conflicting observation is routed to the existing coordinator, not a new settlement path.
  expect(await observeResource(a,scope,resource,opts(),async()=>({kind:"verified",value:{...fact,factKey:id(),reference:"foreign"}}),apply)).toBe("applied");
  expect(await tx(t=>t.db.selectFrom("purchase_receipts").select("id").where("order_id","=",orderId).execute())).toHaveLength(1);
  expect(await tx(t=>t.db.selectFrom("adjustment_cases").select("id").where("customer_id","=",customer.customerId).execute())).toHaveLength(1);
});

test("account retry hint suppresses other resource reads, without blocking another account",async()=>{
  const scope={projectId,environment:"test" as const};
  const opts={deadline:Date.now()+10000,reserveMs:1000};
  const accountId=id();
  expect(await observeResource(a,scope,{accountId,kind:"payment",originalId:"one"},opts,
    async()=>({kind:"rate_limited",retryAfterMs:60000}),async()=>{})).toBe("applied");
  expect(await observeResource(b,scope,{accountId,kind:"payment",originalId:"two"},opts,
    async()=>{throw new Error("account limit bypass");},async()=>{})).toBe("busy");
  expect(await observeResource(b,scope,{accountId:id(),kind:"payment",originalId:"two"},opts,
    async()=>({kind:"unavailable"}),async()=>{})).toBe("applied");
});

async function createDueAttempt(due:string):Promise<string>{
  const scope={projectId,environment:"test" as const};
  const identity={externalId:id()};
  const customer=await tx(t=>resolveCustomer(t,scope,identity,{scope,identity}));
  const binding={...scope,accountId:id(),provider:"stripe" as const,merchantRef:id()};
  await insert(h.client,schema,"merchant_provider_accounts",{id:binding.accountId,project_id:projectId,environment:"test",provider:binding.provider,merchant_ref:binding.merchantRef,verified_at:new Date()});
  await insert(h.client,schema,"credential_versions",{id:id(),project_id:projectId,environment:"test",account_id:binding.accountId,purpose:"api",version:1,source:"environment",activated_at:new Date()});
  const remoteCustomerId=id();
  await tx(t=>bindProviderCustomer(t,customer,binding,remoteCustomerId,{customer,binding,remoteId:remoteCustomerId}));
  const orderId=await tx(t=>createOrder(t,customer,id()));
  const order={...customer,orderId};
  const revisionId=await tx(t=>approveRevision(t,order,{mode:"payment",amountMinor:100n,currency:"USD",terms:{features:["download"]}}));
  const sessionId=await tx(t=>openCheckout(t,order,revisionId,new Date(Date.now()+120000)));
  const dispatch=await tx(t=>claimCheckout(t,{...order,sessionId,binding,credentialVersion:1}));
  if(dispatch.kind!=="dispatch")throw new Error("Expected dispatch");
  await h.client.query(`UPDATE ${schema}.provider_transactions SET next_reconcile_at=$1 WHERE id=$2`,[due,dispatch.claim.attemptId]);
  return dispatch.claim.attemptId;
}

test("Independent F19 exact timestamp keyset advances across same-millisecond rows and ties",async()=>{
  const scope={projectId,environment:"test" as const};
  const stamps=[".123999Z",".123456Z",".123001Z",".123456Z",".124000Z",".123001Z"];
  const expected=[];
  for(const stamp of stamps){
    const due="2020-01-01T00:00:00"+stamp;
    expected.push({id:await createDueAttempt(due),due});
  }
  expected.sort((x,y)=>x.due.localeCompare(y.due)||x.id.localeCompare(y.id));
  for(const limit of [1,2,3]){
    let cursor:Parameters<typeof dueCandidates>[4];
    const seen:string[]=[];
    while(seen.length<expected.length){
      const page=await tx(t=>dueCandidates(t,scope,"money",limit,cursor));
      expect(page).toHaveLength(limit);
      for(const row of page){
        expect(seen).not.toContain(row.id);
        expect(row.due_at).toBe(expected[seen.length]!.due);
        seen.push(row.id);
      }
      const tail=page.at(-1)!;
      cursor={dueAt:tail.due_at,id:tail.id,kind:tail.kind};
    }
    expect(seen).toEqual(expected.map(x=>x.id));
    console.info("exact cursor progress",limit,seen.length,"unique rows");
  }
  expect(await tx(t=>dueCandidates(t,{...scope,environment:"live"},"money",1))).toEqual([]);
});

test("Independent F18 explicit ten-second budget deferrals are counted and never advance successful sweep",async()=>{
  const scope={projectId,environment:"live" as const};
  const empty={async work(){return {processed:0,healed:0,skipped:0,error:null};},
    async backlog(){return {remaining:0,oldestAt:null};}};
  const processors:RepairProcessors={inbox:empty,money:empty,subscriptions:empty,hooks:empty,cleanup:empty};
  const options=()=>({deadline:Date.now()+30000,requestMs:10000,reserveMs:2000});
  const jobRow=async()=>(await h.client.query(`SELECT last_success_at,last_error_code FROM ${schema}.job_leases WHERE project_id=$1 AND environment='live' AND job_key='repair:sweep'`,[projectId])).rows[0];
  expect((await runRepair(a,scope,processors,options())).error).toBeNull();
  const success=(await jobRow()).last_success_at;
  expect(success).toBeInstanceOf(Date);
  let deferrals=0;
  const defer={async work(ctx:Parameters<RepairProcessors["inbox"]["work"]>[0]){
    expect(ctx.limit).toBe(1);
    expect(ctx.deadline-Date.now()).toBeLessThanOrEqual(10000);
    // Explicitly unsent: no claim, no attempt, no retry scheduling.
    deferrals++;
    return {processed:0,healed:0,skipped:0,deferred:1,error:null};
  },async backlog(){return {remaining:1,oldestAt:Date.now()-1000};}};
  const deferred=await runRepair(b,scope,{...processors,inbox:defer,hooks:defer},options());
  expect(deferred).toMatchObject({processed:0,healed:0,skipped:0,deferred:2,error:"partial_failure",remaining:2});
  expect(deferred.byClass.inbox).toMatchObject({deferred:1,error:"deadline"});
  expect(deferred.byClass.hooks).toMatchObject({deferred:1,error:"deadline"});
  expect(deferrals).toBe(2);
  expect(await jobRow()).toMatchObject({last_success_at:success,last_error_code:"partial_failure"});
  const unknown={...empty,async work(){return {processed:0,healed:0,skipped:0,error:"deadline" as const};}};
  const unknownResult=await runRepair(a,scope,{...processors,inbox:unknown},options());
  expect(unknownResult).toMatchObject({deferred:0,error:"partial_failure"});
  expect(unknownResult.byClass.inbox.error).toBe("deadline");
  expect(await jobRow()).toMatchObject({last_success_at:success,last_error_code:"partial_failure"});
  expect(await runRepair(a,scope,processors,options())).toMatchObject({deferred:0,error:null,remaining:0});
});
