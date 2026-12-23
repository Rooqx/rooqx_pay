import { Pool } from "pg";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, test } from "vitest";
import { startPostgres, type PostgresHarness } from "./postgres";
import { install, provision, roles } from "./initial-schema-fixtures";
import { parseConfig } from "../../src/foundation/config";
import { createDatabaseClientFromConfig } from "../../src/infra/database/client";
import type { DatabaseSchema } from "../../src/infra/database/schema";
import { acquireLease, releaseLease, withFence, heartbeat, type RepairDb, type RepairScope } from "../../src/orchestration/reconciliation/leases";
import { repairClasses, runRepair, type RepairProcessors } from "../../src/orchestration/reconciliation/runner";
import { observeResource } from "../../src/orchestration/reconciliation/observation";

const schema="capacity_sweep";
let h:PostgresHarness, a:RepairDb,b:RepairDb,scope:RepairScope;
const pools:Pool[]=[];
beforeAll(async()=>{
  h=await startPostgres();
  await provision(h); await install(h,schema);
  scope={projectId:(await h.client.query<{id:string}>(`SELECT id FROM ${schema}.projects`)).rows[0]!.id,environment:"test"};
  for(let i=0;i<2;i++) pools.push(new Pool({connectionString:h.databaseUrl,max:2,options:`-c role=${roles.runtime}`}));
  [a,b]=pools.map(database=>createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",schema,database}))) as [RepairDb,RepairDb];
  await h.client.query(`CREATE TABLE ${schema}.capacity_queue(project_id uuid,environment text,class text,id int,due timestamptz,done boolean DEFAULT false,PRIMARY KEY(project_id,environment,class,id));
    GRANT SELECT,UPDATE ON ${schema}.capacity_queue TO "${roles.runtime}"`);
});
afterAll(async()=>{
  await Promise.allSettled([a?.close(),b?.close()]);
  await Promise.allSettled(pools.map(p=>p.end()));
  await h?.stop();
});
const budget=()=>({deadline:Date.now()+30000,requestMs:1000,reserveMs:1000});
const idle={processed:0,healed:0,skipped:0,error:null} as const;
test("F19 atomic rotation survives five acquisitions interrupted before the first processor",async()=>{
  for(let first=0;first<5;first++){
    const lease=(await acquireLease(a,scope,"repair:sweep",90000,0,true))!;
    expect(lease.nextClass).toBe(first);
    expect((await h.client.query(`SELECT next_class FROM ${schema}.job_leases WHERE id=$1`,[lease.id])).rows[0]!.next_class).toBe((first+1)%5);
    expect(await acquireLease(b,scope,"repair:sweep",90000,0,true)).toBeNull();
    // Deterministic expiry simulates process loss without a 90-second sleep.
    await h.client.query(`UPDATE ${schema}.job_leases SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1`,[lease.id]);
    expect(await releaseLease(a,lease)).toBe(false);
    expect(await heartbeat(a,lease)).toBe(false);
  }
});
test("F19 actual scoped synthetic cleanup reclaims empty slots; paused backlog stays visible",async()=>{
  for(const kind of ["cleanup","money"]) await h.client.query(`
    INSERT INTO ${schema}.capacity_queue(project_id,environment,class,id,due)
    SELECT $1::uuid,'test',$2::text,g,clock_timestamp()-interval '1 hour' FROM generate_series(1,100) g
    UNION ALL SELECT $1::uuid,'live',$2::text,g,clock_timestamp()-interval '1 hour' FROM generate_series(1,100) g`,[scope.projectId,kind]);
  const processors=Object.fromEntries(repairClasses.map(kind=>[kind,{
    async work(c:Parameters<RepairProcessors["cleanup"]["work"]>[0]){
      if(kind==="money") return {...idle,deferred:1,error:"unavailable" as const};
      const rows=await c.commit(async tx=>(await sql`UPDATE capacity_queue SET done=true WHERE
        (project_id,environment,class,id) IN (SELECT project_id,environment,class,id FROM capacity_queue
        WHERE project_id=${c.projectId} AND environment=${c.environment} AND class=${kind} AND NOT done
        AND due<=statement_timestamp() ORDER BY due,id LIMIT ${c.limit} FOR UPDATE SKIP LOCKED) RETURNING id`.execute(tx.db)).rows);
      return {...idle,processed:rows.length,healed:rows.length};
    },
    async backlog(s:RepairScope){
      const row=(await h.client.query<{remaining:string;oldest:Date|null}>(`SELECT count(*)::text AS remaining,min(due) AS oldest FROM ${schema}.capacity_queue WHERE project_id=$1 AND environment=$2 AND class=$3 AND NOT done AND due<=statement_timestamp()`,[s.projectId,s.environment,kind])).rows[0]!;
      return {remaining:Number(row.remaining),oldestAt:row.oldest?.getTime()??null};
    }
  }])) as unknown as RepairProcessors;
  const report=await runRepair(b,scope,processors,budget());
  expect(report).toMatchObject({processed:24,healed:24,deferred:1,remaining:176,error:"partial_failure"});
  expect(report.backlogAgeMs).toBeGreaterThanOrEqual(3600000);
  expect((await h.client.query(`SELECT count(*)::int AS n FROM ${schema}.capacity_queue WHERE environment='live' AND done`)).rows[0]!.n).toBe(0);
  console.info("capacity scoped cleanup",JSON.stringify(report));
  // Continue arrival while a paused neighbor retains its full backlog. Each
  // sweep must drain twenty more healthy rows than the four arriving rows.
  let remaining=report.remaining!;
  const started=Date.now();
  for(let i=0;i<3;i++){
    await h.client.query(`INSERT INTO ${schema}.capacity_queue(project_id,environment,class,id,due)
      SELECT $1,'test','cleanup',g,clock_timestamp() FROM generate_series($2::int,$3::int) g`,
      [scope.projectId,101+4*i,104+4*i]);
    const next=await runRepair(a,scope,processors,budget());
    expect(next.processed).toBe(24);
    expect(next.remaining).toBe(remaining-20);
    remaining=next.remaining!;
  }
  const seconds=(Date.now()-started)/1000;
  console.info(JSON.stringify({syntheticDrain:true,arrivals:12,repaired:72,remaining,arrivalPerSecond:12/seconds,repairPerSecond:72/seconds}));
});
test("T25 account 429 cooldown survives release; another account progresses and stale sweep cannot commit or release",async()=>{
  const job=(await acquireLease(a,scope,"capacity-takeover"))!;
  const identity={accountId:"synthetic-hot",kind:"payment",originalId:"first"};
  let reads=0;
  const opts={deadline:Date.now()+20000,reserveMs:1000};
  expect(await observeResource(a,scope,identity,{...opts,job},async()=>{reads++;return {kind:"rate_limited",retryAfterMs:60000};},async()=>{})).toBe("applied");
  expect(await observeResource(b,scope,{...identity,originalId:"second"},opts,async()=>{reads++;return {kind:"unavailable"};},async()=>{})).toBe("busy");
  expect(await observeResource(b,scope,{...identity,accountId:"healthy"},opts,async()=>{reads++;return {kind:"unavailable"};},async()=>{})).toBe("applied");
  expect(reads).toBe(2);
  await h.client.query(`UPDATE ${schema}.job_leases SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1`,[job.id]);
  const successor=(await acquireLease(b,scope,"capacity-takeover"))!;
  expect(await releaseLease(a,job)).toBe(false);
  await expect(withFence(a,[job],async()=>"obsolete")).rejects.toThrow();
  expect(await withFence(b,[successor],async()=>"current")).toBe("current");
  expect(await releaseLease(b,successor)).toBe(true);
});

test("T25 combined timeout, concurrent takeover, durable cooldown and fresh verified settlement",async()=>{
  const {financialGraph,insertGraph}=await import("./initial-schema-fixtures");
  const {capacityPurchase,committed}=await import("./capacity-purchase-fixture");
  const {dueCandidates}=await import("../../src/orchestration/reconciliation/due");
  const {resourceKey}=await import("../../src/orchestration/reconciliation/leases");
  const {observationSchedule}=await import("../../src/orchestration/reconciliation/policy");
  const graph=financialGraph(scope.projectId);
  await insertGraph(h.client,schema,graph);
  const purchase=await capacityPurchase(h,schema,a,scope,graph.customer);
  const healthy=await capacityPurchase(h,schema,b,scope,graph.customer);
  const oldJob=(await acquireLease(a,scope,"capacity-combined"))!;
  const hot={accountId:graph.account,kind:"refund",originalId:graph.refund};
  const options=()=>({deadline:Date.now()+15000,reserveMs:200});
  let hotReads=0;
  expect(await observeResource(a,scope,hot,{...options(),job:oldJob},async()=>{
    hotReads++;return {kind:"rate_limited",retryAfterMs:60000};
  },async()=>{})).toBe("applied");
  const hint=(await h.client.query(`SELECT lease_until,lease_owner FROM ${schema}.job_leases WHERE job_key=$1`,
    [resourceKey(graph.account,"account","")])).rows[0]!;
  expect(hint.lease_owner).toBeNull();
  expect(hint.lease_until.getTime()-Date.now()).toBeGreaterThan(59000);
  await h.client.query(`UPDATE ${schema}.adjustment_cases SET deadline=clock_timestamp()-interval '1 second',next_reconcile_at=clock_timestamp()+interval '1 hour' WHERE id=$1`,[graph.adjustment]);
  expect(await committed(a,tx=>dueCandidates(tx,scope,"money",1,undefined,true))).toMatchObject([{id:graph.adjustment,kind:"case",provider_due:false}]);
  const now=Date.now(),schedule=observationSchedule(now-72*3600000+1000,now,30000,86400000,60000);
  expect(schedule.nextAt).toBe(now+1000);
  expect(schedule.providerAt).toBe(now+90000);

  let entered!:()=>void,late!:()=>void,freshEntered!:()=>void,freshResume!:()=>void;
  const start=new Promise<void>(r=>{entered=r;});
  const oldBarrier=new Promise<void>(r=>{late=r;});
  const newStart=new Promise<void>(r=>{freshEntered=r;});
  const newBarrier=new Promise<void>(r=>{freshResume=r;});
  let staleApplies=0,freshReads=0;
  const old=observeResource(a,scope,purchase.identity,{deadline:Date.now()+1600,reserveMs:500,job:oldJob},async()=>{
    entered();await oldBarrier;return {kind:"verified",value:purchase.fact};
  },async(tx,result)=>{staleApplies++;await purchase.apply(tx,result);}).then(()=>null,error=>error);
  try {
    await start;
    // Expire only the in-flight owner's fences; the hot account's retry hint survives takeover.
    await h.client.query(`UPDATE ${schema}.job_leases SET lease_until=clock_timestamp()-interval '1 second',
      started_at=clock_timestamp()-interval '4 seconds' WHERE id=$1 OR job_key IN ($2,$3)`,
      [oldJob.id,resourceKey(purchase.identity.accountId,"account",""),resourceKey(purchase.identity.accountId,purchase.identity.kind,purchase.identity.originalId)]);
    const successor=(await acquireLease(b,scope,"capacity-combined"))!;
    expect(await releaseLease(a,oldJob)).toBe(false);
    const fresh=observeResource(b,scope,purchase.identity,{...options(),job:successor},async({identity})=>{
      expect(identity.originalId).toBe(purchase.dispatch.claim.attemptId);
      freshReads++;freshEntered();await newBarrier;return {kind:"verified",value:purchase.fact};
    },purchase.apply);
    try {
      await newStart;
      expect(await observeResource(a,scope,{...hot,originalId:"other"},{...options(),job:successor},async()=>{
        hotReads++;return {kind:"unavailable"};
      },async()=>{})).toBe("busy");
      expect(await observeResource(a,scope,healthy.identity,{...options(),job:successor},async()=>({kind:"verified",value:healthy.fact}),healthy.apply)).toBe("applied");
      expect(await old).toBeInstanceOf(Error); // transport reserve expires while successor owns the resource
      late(); // old verified transport completion is discarded; it cannot enter settlement
      expect(staleApplies).toBe(0);
      expect(await releaseLease(a,oldJob)).toBe(false);
      expect(await heartbeat(b,successor)).toBe(true);
    } finally {freshResume();}
    expect(await fresh).toBe("applied");
    expect(await releaseLease(b,successor)).toBe(true);
    const receipts=await h.client.query(`SELECT order_id,count(*)::int AS n FROM ${schema}.purchase_receipts
      WHERE order_id IN ($1,$2) GROUP BY order_id`,[purchase.order.orderId,healthy.order.orderId]);
    expect(receipts.rows.map(r=>r.n)).toEqual([1,1]);
    expect(hotReads).toBe(1);
    expect(freshReads).toBe(1);
    expect((await h.client.query(`SELECT lease_until FROM ${schema}.job_leases WHERE job_key=$1`,[resourceKey(graph.account,"account","")])).rows[0]!.lease_until).toEqual(hint.lease_until);
    console.info(JSON.stringify({combinedT25:true,hotReads,freshReads,staleApplies,receipts:receipts.rowCount,deadlineExhausted:true}));
  } finally {late();freshResume();await old;}
},20000);
